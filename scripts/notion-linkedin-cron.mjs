#!/usr/bin/env node
/**
 * Standalone Notion to LinkedIn Auto-Publisher for GitHub Actions & Cloud Cron.
 * Runs 100% autonomously in the cloud even when your PC is offline.
 * 
 * Flow:
 * 1. Queries Notion database "Content Hub" (346fb75f-5244-8082-abd6-ca783b5c4666)
 * 2. Filters posts in "À Publier" sorted by "Date de publication" ascending
 * 3. Checks if the earliest post has scheduledDate <= Now
 * 4. Extracts post text and the exact verified visual (cover / media block)
 * 5. Uploads image to LinkedIn and publishes via UGC Posts API
 * 6. Updates Notion status to "Fait"
 */

const COMPOSIO_MCP_URL = process.env.COMPOSIO_MCP_URL || "https://connect.composio.dev/mcp";
const COMPOSIO_API_KEY = process.env.COMPOSIO_API_KEY;
const NOTION_DATABASE_ID = process.env.NOTION_DATABASE_ID;
const LINKEDIN_AUTHOR_URN = process.env.LINKEDIN_AUTHOR_URN;
const NOTIFY_EMAIL = process.env.NOTIFY_EMAIL || "fasfranck@gmail.com";

function getRunUrl() {
  const repo = process.env.GITHUB_REPOSITORY;
  const runId = process.env.GITHUB_RUN_ID;
  return repo && runId ? `https://github.com/${repo}/actions/runs/${runId}` : null;
}

function getParisDateParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Paris",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  }).formatToParts(date);
  const map = Object.fromEntries(parts.map(p => [p.type, p.value]));
  return {
    dateStr: `${map.year}-${map.month}-${map.day}`,
    hour: parseInt(map.hour, 10),
    timeStr: `${map.hour}:${map.minute}`
  };
}

function unwrapNotionResults(result) {
  if (result?.successful === false || result?.error) {
    throw new Error(`Composio Notion query failed: ${JSON.stringify(result).slice(0, 500)}`);
  }
  const inner = result?.data?.results?.[0]?.response;
  const rawResults =
    result?.data?.data?.results ??
    inner?.data?.data?.results ??
    inner?.data?.results ??
    inner?.data_preview?.data?.results ??
    null;
  if (!Array.isArray(rawResults)) {
    throw new Error(`Unexpected Notion response shape from Composio: ${JSON.stringify(result).slice(0, 500)}`);
  }
  return rawResults;
}

async function sendNotificationEmail(subject, bodyLines) {
  if (isDryRun) {
    console.log(`[DRY RUN] Would send email to ${NOTIFY_EMAIL}: ${subject}`);
    return;
  }
  const runUrl = getRunUrl();
  const fullBody = [
    ...bodyLines,
    ...(runUrl ? ["", `Logs GitHub Actions : ${runUrl}`] : [])
  ].join("\n");

  try {
    await callComposioTool("COMPOSIO_MULTI_EXECUTE_TOOL", {
      sync_response_to_workbench: false,
      thought: "Send LinkedIn auto-publisher status notification email via Gmail.",
      tools: [
        {
          tool_slug: "GMAIL_SEND_EMAIL",
          arguments: {
            recipient_email: NOTIFY_EMAIL,
            subject,
            body: fullBody,
            is_html: false
          }
        }
      ]
    });
    console.log(`      📧 Email envoyé à ${NOTIFY_EMAIL} (${subject})`);
  } catch (mailErr) {
    console.warn(`      ⚠️ Impossible d'envoyer l'email de notification : ${mailErr.message}`);
  }
}

async function hasPublishedPostToday(parisDateStr) {
  const result = await callComposioTool("COMPOSIO_PROXY_EXECUTE", {
    toolkit_slug: "notion",
    method: "POST",
    endpoint: `/v1/databases/${NOTION_DATABASE_ID}/query`,
    parameters: [
      { name: "Notion-Version", type: "header", value: "2022-06-28" }
    ],
    body: {
      filter: {
        and: [
          { property: "Statut", status: { equals: "Fait" } },
          { property: "Date de publication", date: { equals: parisDateStr } }
        ]
      },
      page_size: 1
    }
  });
  const rows = unwrapNotionResults(result);
  return rows.length > 0;
}

if (!COMPOSIO_API_KEY) {
  console.error("❌ Erreur : La variable d'environnement COMPOSIO_API_KEY est requise.");
  process.exit(1);
}
if (!NOTION_DATABASE_ID) {
  console.error("❌ Erreur : La variable d'environnement NOTION_DATABASE_ID est requise.");
  process.exit(1);
}
if (!LINKEDIN_AUTHOR_URN) {
  console.error("❌ Erreur : La variable d'environnement LINKEDIN_AUTHOR_URN est requise.");
  process.exit(1);
}

const isDryRun = process.argv.includes("--dry-run");

// Helper to execute tools through Composio MCP with retry
async function callComposioTool(toolName, args, retries = 3) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const req = {
        jsonrpc: "2.0",
        id: Date.now(),
        method: "tools/call",
        params: {
          name: toolName,
          arguments: args
        }
      };

      const res = await fetch(COMPOSIO_MCP_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Accept": "application/json, text/event-stream",
          "x-consumer-api-key": COMPOSIO_API_KEY
        },
        body: JSON.stringify(req)
      });

      if (!res.ok) {
        throw new Error(`Composio MCP returned HTTP ${res.status}: ${await res.text()}`);
      }

      const responseText = await res.text();
      const lines = responseText.split("\n");
      for (const line of lines) {
        if (line.startsWith("data:")) {
          const dataStr = line.slice(5).trim();
          if (!dataStr) continue;
          try {
            const parsed = JSON.parse(dataStr);
            const textContent = parsed.result?.content?.[0]?.text;
            if (textContent) {
              return JSON.parse(textContent);
            }
          } catch (err) {
            // continue parsing
          }
        }
      }

      throw new Error(`Failed to parse SSE response from Composio: ${responseText.slice(0, 300)}`);
    } catch (err) {
      if (attempt === retries) throw err;
      console.warn(`      ⚠️ Attempt ${attempt}/${retries} failed (${err.message}). Retrying in 2s...`);
      await new Promise(r => setTimeout(r, 2000));
    }
  }
}

async function getDuePostsFromNotion() {
  console.log(`[1/4] 🔍 Querying Notion database (${NOTION_DATABASE_ID})...`);
  
  const result = await callComposioTool("COMPOSIO_PROXY_EXECUTE", {
    toolkit_slug: "notion",
    method: "POST",
    endpoint: `/v1/databases/${NOTION_DATABASE_ID}/query`,
    parameters: [
      { name: "Notion-Version", type: "header", value: "2022-06-28" }
    ],
    body: {
      filter: {
        property: "Statut",
        status: { equals: "À Publier" }
      },
      sorts: [
        { property: "Date de publication", direction: "ascending" }
      ],
      page_size: 5
    }
  });

  if (result?.successful === false || result?.error) {
    throw new Error(`Composio Notion query failed: ${JSON.stringify(result).slice(0, 500)}`);
  }

  // Unwrap both legacy ({ data: { data: { results } } }) and new ({ data: { results: [{ response: { data | data_preview: { data: { results } } } }] } }) envelopes
  const inner = result?.data?.results?.[0]?.response;
  const rawResults =
    result?.data?.data?.results ??
    inner?.data?.data?.results ??
    inner?.data?.results ??
    inner?.data_preview?.data?.results ??
    null;

  if (!Array.isArray(rawResults)) {
    throw new Error(`Unexpected Notion response shape from Composio: ${JSON.stringify(result).slice(0, 500)}`);
  }

  console.log(`      Found ${rawResults.length} pending post(s) in "À Publier".`);

  const now = new Date();
  const duePosts = [];
  const futurePosts = [];

  for (const page of rawResults) {
    const props = page.properties || {};
    
    // Status
    const statusObj = props.Statut?.status || props.Statut?.select;
    const statusName = statusObj?.name || "";

    // Publication Date
    const dateObj = props["Date de publication"]?.date;
    if (!dateObj || !dateObj.start) continue;

    const postDate = new Date(dateObj.start);

    // Extract title & text
    const titleParts = props["Nom du contenu"]?.title || [];
    const title = titleParts.map(t => t.plain_text || "").join("").trim();

    const contentParts = props.Contenu?.rich_text || [];
    const content = contentParts.map(t => t.plain_text || "").join("").trim();

    // Extract visual: prioritize "Image" (files) property, fallback to page cover
    let imageUrl = null;
    const imageFiles = props.Image?.files || [];
    if (imageFiles.length > 0) {
      const firstFile = imageFiles[0];
      imageUrl = firstFile.external?.url || firstFile.file?.url || null;
    }
    if (!imageUrl) {
      imageUrl = page.cover?.external?.url || page.cover?.file?.url || null;
    }

    const postInfo = {
      id: page.id,
      title,
      content,
      scheduledDate: dateObj.start,
      status: statusName,
      imageUrl
    };

    if (postDate <= now) {
      duePosts.push(postInfo);
    } else {
      futurePosts.push(postInfo);
    }
  }

  if (futurePosts.length > 0) {
    console.log(`\n⏳ Scheduled pending posts (${futurePosts.length}):`);
    for (const fp of futurePosts) {
      console.log(`   - "${fp.title}" at ${fp.scheduledDate}`);
    }
  }

  return duePosts;
}

async function uploadImageToLinkedIn(imageUrl) {
  console.log(`      📥 Downloading image: ${imageUrl}`);
  let buffer;
  let contentType = "image/jpeg";
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const imgRes = await fetch(imageUrl);
      if (!imgRes.ok) {
        throw new Error(`Failed to download image from ${imageUrl}: ${imgRes.statusText}`);
      }
      buffer = await imgRes.arrayBuffer();
      contentType = imgRes.headers.get("content-type") || "image/jpeg";
      break;
    } catch (err) {
      if (attempt === 3) throw err;
      console.warn(`      ⚠️ Image download attempt ${attempt}/3 failed (${err.message}). Retrying in 2s...`);
      await new Promise(r => setTimeout(r, 2000));
    }
  }

  console.log(`      📤 Registering image upload with LinkedIn...`);
  const regResult = await callComposioTool("COMPOSIO_PROXY_EXECUTE", {
    toolkit_slug: "linkedin",
    method: "POST",
    endpoint: "/v2/assets?action=registerUpload",
    body: {
      registerUploadRequest: {
        recipes: ["urn:li:digitalmediaRecipe:feedshare-image"],
        owner: LINKEDIN_AUTHOR_URN,
        supportedUploadMechanism: ["SYNCHRONOUS_UPLOAD"]
      }
    }
  });

  const regInner = regResult?.data?.results?.[0]?.response;
  const regBody =
    regResult?.data?.data ??
    regInner?.data?.data ??
    regInner?.data_preview?.data ??
    regInner?.data ??
    null;
  const uploadMech = regBody?.value?.uploadMechanism?.["com.linkedin.digitalmedia.uploading.MediaUploadHttpRequest"];
  const uploadUrl = uploadMech?.uploadUrl;
  const assetUrn = regBody?.value?.asset;

  if (!uploadUrl || !assetUrn) {
    throw new Error(`Failed to get upload URL from LinkedIn registration: ${JSON.stringify(regResult)}`);
  }

  console.log(`      ⬆️ Uploading bytes to LinkedIn CDN (${buffer.byteLength} bytes)...`);
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const putRes = await fetch(uploadUrl, {
        method: "PUT",
        headers: {
          "Content-Type": contentType,
          "media-type-family": "STILLIMAGE"
        },
        body: buffer
      });

      if (!putRes.ok && putRes.status !== 201) {
        throw new Error(`LinkedIn image upload failed with status ${putRes.status}: ${await putRes.text()}`);
      }
      break;
    } catch (err) {
      if (attempt === 3) throw err;
      console.warn(`      ⚠️ Image upload attempt ${attempt}/3 failed (${err.message}). Retrying in 2s...`);
      await new Promise(r => setTimeout(r, 2000));
    }
  }

  console.log(`      ✅ Image successfully uploaded! Asset URN: ${assetUrn}`);
  return assetUrn;
}

async function publishPostToLinkedIn(post, assetUrn = null) {
  console.log(`[3/4] 🚀 Publishing to LinkedIn: "${post.title}"...`);

  const shareContent = {
    shareCommentary: {
      text: post.content
    },
    shareMediaCategory: assetUrn ? "IMAGE" : "NONE"
  };

  if (assetUrn) {
    shareContent.media = [
      {
        status: "READY",
        description: { text: post.title },
        media: assetUrn,
        title: { text: post.title }
      }
    ];
  }

  const payload = {
    author: LINKEDIN_AUTHOR_URN,
    lifecycleState: "PUBLISHED",
    specificContent: {
      "com.linkedin.ugc.ShareContent": shareContent
    },
    visibility: {
      "com.linkedin.ugc.MemberNetworkVisibility": "PUBLIC"
    }
  };

  const postResult = await callComposioTool("COMPOSIO_PROXY_EXECUTE", {
    toolkit_slug: "linkedin",
    method: "POST",
    endpoint: "/v2/ugcPosts",
    parameters: [
      { name: "X-Restli-Protocol-Version", type: "header", value: "2.0.0" }
    ],
    body: payload
  });

  const postInner = postResult?.data?.results?.[0]?.response;
  const shareUrn =
    postResult?.data?.headers?.["x-restli-id"] ??
    postResult?.data?.data?.id ??
    postInner?.data?.headers?.["x-restli-id"] ??
    postInner?.data?.data?.id ??
    postInner?.data_preview?.headers?.["x-restli-id"] ??
    postInner?.data_preview?.data?.id ??
    null;
  if (!shareUrn) {
    throw new Error(`LinkedIn post failed: ${JSON.stringify(postResult)}`);
  }

  const url = `https://www.linkedin.com/feed/update/${shareUrn}/`;
  console.log(`      🎉 Post is LIVE on LinkedIn: ${url}`);
  return { shareUrn, url };
}

async function updateNotionPageStatus(pageId) {
  console.log(`[4/4] 📝 Updating Notion page status to "Fait"...`);

  await callComposioTool("COMPOSIO_PROXY_EXECUTE", {
    toolkit_slug: "notion",
    method: "PATCH",
    endpoint: `/v1/pages/${pageId}`,
    parameters: [
      { name: "Notion-Version", type: "header", value: "2022-06-28" }
    ],
    body: {
      properties: {
        "Statut": {
          status: { name: "Fait" }
        }
      }
    }
  });

  console.log(`      ✅ Notion page marked as "Fait".`);
}

async function run() {
  const now = new Date();
  const paris = getParisDateParts(now);

  console.log("==================================================");
  console.log("🤖 NOTION TO LINKEDIN AUTONOMOUS CLOUD CRON");
  console.log(`Current Time (UTC): ${now.toISOString()}`);
  console.log(`Current Time (Paris): ${paris.dateStr} ${paris.timeStr}`);
  console.log(`Notify Email: ${NOTIFY_EMAIL}`);
  console.log(`Dry Run: ${isDryRun}`);
  console.log("==================================================\n");

  const duePosts = await getDuePostsFromNotion();
  let publishedThisRun = 0;

  if (duePosts.length === 0) {
    console.log("\n✨ No posts are due for publication at this time. All caught up!");
  } else {
    console.log(`\n📌 Found ${duePosts.length} post(s) ready to publish:`);
    for (const post of duePosts) {
      console.log(`   - "${post.title}" (Scheduled: ${post.scheduledDate}, Image: ${post.imageUrl ? "Yes" : "None"})`);
    }

    // Publish each due post sequentially
    for (const post of duePosts) {
      console.log(`\n--- Processing: "${post.title}" ---`);

      if (isDryRun) {
        console.log(`[DRY RUN] Would upload image: ${post.imageUrl}`);
        console.log(`[DRY RUN] Would publish to LinkedIn: "${post.title}"`);
        console.log(`[DRY RUN] Would mark Notion page ${post.id} as "Fait"`);
        continue;
      }

      try {
        let assetUrn = null;
        if (post.imageUrl) {
          try {
            assetUrn = await uploadImageToLinkedIn(post.imageUrl);
          } catch (imgErr) {
            console.warn(`      ⚠️ Image upload failed: ${imgErr.message}. Skipping post to honor visual validation rule.`);
            await sendNotificationEmail(
              `[LinkedIn ÉCHEC] ${post.title}`,
              [
                "Statut : Échec (upload d'image)",
                `Sujet du post : ${post.title}`,
                `Date prévue : ${post.scheduledDate}`,
                `Erreur : ${imgErr.message}`,
                "Le post n'a pas été publié afin de ne pas altérer son visuel."
              ]
            );
            continue; // Honor Franck's rule: never publish with broken/changed image
          }
        }

        const { url } = await publishPostToLinkedIn(post, assetUrn);
        await updateNotionPageStatus(post.id);
        publishedThisRun++;
        console.log(`✅ Successfully published "${post.title}"! -> ${url}\n`);

        await sendNotificationEmail(
          `[LinkedIn OK] ${post.title}`,
          [
            "Statut : Publié (Fait)",
            `Sujet du post : ${post.title}`,
            `Date prévue : ${post.scheduledDate}`,
            `Lien de la publication : ${url}`
          ]
        );
      } catch (err) {
        console.error(`❌ Failed to publish post "${post.title}":`, err.message);
        await sendNotificationEmail(
          `[LinkedIn ÉCHEC] ${post.title}`,
          [
            "Statut : Échec de publication",
            `Sujet du post : ${post.title}`,
            `Date prévue : ${post.scheduledDate}`,
            `Erreur : ${err.message}`
          ]
        );
      }
    }
  }

  // Daily 18h check (Paris time): alert if zero post was published today
  if (paris.hour === 18 && publishedThisRun === 0) {
    console.log(`\n🕕 Contrôle 18h (${paris.dateStr}) : vérification qu'au moins un post est publié aujourd'hui...`);
    const alreadyPublishedToday = await hasPublishedPostToday(paris.dateStr);
    if (!alreadyPublishedToday) {
      await sendNotificationEmail(
        `[LinkedIn ALERTE 18h] Aucun post publié le ${paris.dateStr}`,
        [
          "Statut : Aucune publication détectée aujourd'hui",
          `Date : ${paris.dateStr} (vérifié à ${paris.timeStr} heure de Paris)`,
          "Aucun post n'est en statut « Fait » pour la journée d'aujourd'hui dans Notion Content Hub."
        ]
      );
    } else {
      console.log("      ✅ Au moins un post a déjà été publié aujourd'hui.");
    }
  }

  console.log("\n==================================================");
  console.log("🎯 Run completed successfully.");
  console.log("==================================================");
}

run().catch(async err => {
  console.error("Fatal Error:", err);
  await sendNotificationEmail(
    "[LinkedIn ÉCHEC] Erreur critique du cron",
    [
      "Statut : Échec critique du workflow",
      `Erreur : ${err?.message || String(err)}`
    ]
  );
  process.exit(1);
});

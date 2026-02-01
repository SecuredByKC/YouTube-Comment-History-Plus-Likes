// Background service worker for YouTube Comment History Viewer

// Simple background logger -> chrome.storage.local
const bgLogger = (() => {
  const originals = {
    log: console.log,
    warn: console.warn,
    error: console.error,
    info: console.info
  };

  function formatArgs(args) {
    return args.map(arg => {
      if (arg instanceof Error) {
        return `${arg.name}: ${arg.message}\nStack: ${arg.stack}`;
      }
      if (typeof arg === 'object') {
        try {
          return JSON.stringify(arg);
        } catch (e) {
          return '[Unserializable Object]';
        }
      }
      return String(arg);
    }).join(' ');
  }

  async function append(level, args) {
    try {
      const timestamp = new Date().toISOString();
      const entry = `${timestamp} [BACKGROUND] [${level}] ${formatArgs(args)}`;
      const result = await chrome.storage.local.get(['extensionLogs']);
      let logs = result.extensionLogs || [];
      logs.push(entry);
      if (logs.length > 3000) logs = logs.slice(-3000);
      await chrome.storage.local.set({ extensionLogs: logs });
    } catch (e) {
      originals.error('Failed to write background log:', e);
    }
  }

  console.log = (...args) => {
    originals.log(...args);
    append('LOG', args);
  };
  console.warn = (...args) => {
    originals.warn(...args);
    append('WARNING', args);
  };
  console.error = (...args) => {
    originals.error(...args);
    append('ERROR', args);
  };
  console.info = (...args) => {
    originals.info(...args);
    append('INFO', args);
  };

  return { append };
})();

// When extension icon is clicked, open the viewer
chrome.action.onClicked.addListener(() => {
  chrome.tabs.create({ url: chrome.runtime.getURL('viewer.html') });
});

// Message handler
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const { action } = message;

  // Scanning complete - open viewer
  if (action === 'scanningComplete') {
    console.log('[BG] Scan complete:', message.commentCount, 'comments');
    chrome.tabs.create({ url: chrome.runtime.getURL('viewer.html') });
    sendResponse({ success: true });
    return true;
  }

  // Get auth token
  if (action === 'getAuthToken') {
    getAuthToken(message.interactive)
      .then(token => sendResponse({ success: true, token }))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }

  // Fetch likes for comments
  if (action === 'fetchLikesForComments') {
    fetchLikesForComments(message.comments)
      .then(result => sendResponse({ success: true, comments: result }))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }

  // Fetch YouTube channel info for display name
  if (action === 'getChannelInfo') {
    getChannelInfo()
      .then(result => sendResponse({ success: true, userName: result }))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }

  // Open history page for scanning
  if (action === 'openHistoryPage') {
    chrome.tabs.create({
      url: 'https://myactivity.google.com/page?hl=en&page=youtube_comments'
    });
    sendResponse({ success: true });
    return true;
  }
});

async function getChannelInfo() {
  let token;
  try {
    token = await getAuthToken(false);
  } catch (e) {
    token = await getAuthToken(true);
  }

  const url = new URL('https://www.googleapis.com/youtube/v3/channels');
  url.searchParams.set('part', 'snippet');
  url.searchParams.set('mine', 'true');

  let response = await fetch(url.toString(), {
    headers: {
      'Authorization': `Bearer ${token}`,
      'Accept': 'application/json'
    }
  });

  if (response.status === 401) {
    const refreshed = await getAuthToken(true);
    response = await fetch(url.toString(), {
      headers: {
        'Authorization': `Bearer ${refreshed}`,
        'Accept': 'application/json'
      }
    });
  }

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Channel info error: ${response.status} ${errorText}`);
  }

  const data = await response.json();
  const snippet = data.items?.[0]?.snippet;
  const title = snippet?.title;
  const customUrl = snippet?.customUrl;
  if (customUrl && customUrl.startsWith('@')) return customUrl;
  return title || 'You';
}

// Get OAuth token (refresh cached token on interactive flow)
async function getAuthToken(interactive = true) {
  if (interactive) {
    try {
      const cached = await new Promise(resolve => {
        chrome.identity.getAuthToken({ interactive: false }, (token) => {
          if (chrome.runtime.lastError || !token) return resolve(null);
          resolve(token);
        });
      });
      if (cached) {
        await new Promise(resolve => {
          chrome.identity.removeCachedAuthToken({ token: cached }, resolve);
        });
      }
    } catch (e) {
      // Ignore cache removal issues and continue to interactive auth
    }
  }

  return new Promise((resolve, reject) => {
    chrome.identity.getAuthToken({ interactive }, (token) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
      } else if (token) {
        resolve(token);
      } else {
        reject(new Error('No token received'));
      }
    });
  });
}

// Normalize text for comparison
function normalizeText(text) {
  if (!text) return '';
  return text.toLowerCase().replace(/\s+/g, ' ').replace(/[^\w\s]/g, '').trim();
}

// Check if texts match
function textsMatch(text1, text2) {
  if (!text1 || !text2) return false;
  if (text1 === text2) return true;

  // Substring match
  if (text1.includes(text2) || text2.includes(text1)) return true;

  // Prefix match (first 50 chars)
  if (text1.substring(0, 50) === text2.substring(0, 50)) return true;

  // Word similarity (Jaccard)
  if (text1.length > 20 && text2.length > 20) {
    const words1 = new Set(text1.split(' '));
    const words2 = new Set(text2.split(' '));
    const intersection = [...words1].filter(x => words2.has(x)).length;
    const union = new Set([...words1, ...words2]).size;
    if (intersection / union > 0.7) return true;
  }

  return false;
}

// Fetch likes for a batch of comments
async function fetchLikesForComments(comments) {
  const results = [];

  const withCommentId = [];
  const withoutCommentId = [];

  for (const c of comments) {
    if (c.commentId) {
      withCommentId.push(c);
    } else {
      withoutCommentId.push(c);
    }
  }

  // Get token once
  let token;
  try {
    token = await getAuthToken(false);
  } catch (e) {
    console.error('[BG] Auth failed (silent):', e);
    try {
      token = await getAuthToken(true);
    } catch (interactiveErr) {
      console.error('[BG] Auth failed (interactive):', interactiveErr);
      // Return all comments as unfetched
      for (const c of comments) {
        results.push({ ...c, likeFetched: false });
      }
      return results;
    }
  }

  // First: fetch likes directly by commentId (more reliable, works for replies)
  const commentIdMap = new Map();
  const missingById = [];

  if (withCommentId.length > 0) {
    const commentIdToApiIds = new Map();
    for (const c of withCommentId) {
      const raw = c.commentId || '';
      const apiIds = [];
      if (raw) apiIds.push(raw);
      if (raw.includes('.')) {
        const last = raw.split('.').pop();
        if (last && last !== raw) apiIds.push(last);
      }
      if (apiIds.length) commentIdToApiIds.set(raw, apiIds);
    }
    const ids = [...new Set([...commentIdToApiIds.values()].flat())];
    const batches = [];
    for (let i = 0; i < ids.length; i += 50) {
      batches.push(ids.slice(i, i + 50));
    }

    for (const batch of batches) {
      try {
        const apiComments = await fetchCommentsById(batch, token);
        for (const apiComment of apiComments) {
          commentIdMap.set(apiComment.id, apiComment.likes);
        }
      } catch (err) {
        if (err && err.message === 'AUTH_401') {
          try {
            token = await getAuthToken(true);
            const apiComments = await fetchCommentsById(batch, token);
            for (const apiComment of apiComments) {
              commentIdMap.set(apiComment.id, apiComment.likes);
            }
          } catch (reauthErr) {
            console.error('[BG] Reauth failed fetching comments by id', reauthErr);
          }
        } else {
          console.error('[BG] Error fetching comments by id', err);
        }
      }

      await new Promise(r => setTimeout(r, 50));
    }

    for (const comment of withCommentId) {
      const candidates = commentIdToApiIds.get(comment.commentId) || [comment.commentId];
      const foundId = candidates.find(id => commentIdMap.has(id));
      if (foundId) {
        results.push({
          ...comment,
          likes: commentIdMap.get(foundId),
          likeFetched: true,
          lastLikeUpdate: Date.now()
        });
      } else {
        missingById.push(comment);
      }
    }
  }

  // Fallback: match by video + text for comments without an id (or missing from id lookup)
  const fallbackList = withoutCommentId.concat(missingById);
  if (fallbackList.length > 0) {
    const byVideo = {};
    for (const c of fallbackList) {
      if (c.videoId && /^[a-zA-Z0-9_-]{11}$/.test(c.videoId)) {
        if (!byVideo[c.videoId]) byVideo[c.videoId] = [];
        byVideo[c.videoId].push(c);
      } else {
        results.push({ ...c, likes: c.likes || 0, likeFetched: false });
      }
    }

    // Process each video
    for (const [videoId, videoComments] of Object.entries(byVideo)) {
      try {
        const replyComments = videoComments.filter(c => c.activityType === 'reply');
        const normalComments = videoComments.filter(c => c.activityType !== 'reply');
        let apiComments;
        let apiReplies;
        try {
          apiComments = await fetchMyCommentsForVideo(videoId, token);
          apiReplies = replyComments.length ? await fetchRepliesForVideo(videoId, token) : [];
        } catch (err) {
          if (err && err.message === 'AUTH_401') {
            token = await getAuthToken(true);
            apiComments = await fetchMyCommentsForVideo(videoId, token);
            apiReplies = replyComments.length ? await fetchRepliesForVideo(videoId, token) : [];
          } else {
            throw err;
          }
        }

        for (const comment of normalComments) {
          const normalizedSearch = normalizeText(comment.text);
          let matched = false;

          for (const apiComment of apiComments) {
            if (textsMatch(normalizedSearch, normalizeText(apiComment.text))) {
              results.push({
                ...comment,
                likes: apiComment.likes,
                likeFetched: true,
                lastLikeUpdate: Date.now()
              });
              matched = true;
              break;
            }
          }

          if (!matched) {
            results.push({
              ...comment,
              likes: comment.likes || 0,
              likeFetched: false
            });
          }
        }

        for (const comment of replyComments) {
          const normalizedSearch = normalizeText(comment.text);
          let matched = false;

          for (const apiReply of apiReplies) {
            if (textsMatch(normalizedSearch, normalizeText(apiReply.text))) {
              results.push({
                ...comment,
                likes: apiReply.likes,
                likeFetched: true,
                lastLikeUpdate: Date.now()
              });
              matched = true;
              break;
            }
          }

          if (!matched) {
            results.push({
              ...comment,
              likes: comment.likes || 0,
              likeFetched: false
            });
          }
        }
      } catch (err) {
        console.error('[BG] Error for video', videoId, err);
        for (const c of videoComments) {
          results.push({ ...c, likeFetched: false });
        }
      }

      // Rate limit
      await new Promise(r => setTimeout(r, 300));
    }
  }

  return results;
}

// Fetch user's comments for a video from YouTube API
async function fetchMyCommentsForVideo(videoId, token) {
  const comments = [];

  try {
    const url = new URL('https://www.googleapis.com/youtube/v3/commentThreads');
    url.searchParams.set('part', 'snippet');
    url.searchParams.set('videoId', videoId);
    url.searchParams.set('maxResults', '100');
    url.searchParams.set('textFormat', 'plainText');
    url.searchParams.set('mine', 'true');

    console.log('[BG] Fetching comments for video:', videoId);

    const response = await fetch(url.toString(), {
      headers: {
        'Authorization': `Bearer ${token}`,
        'Accept': 'application/json'
      }
    });

    if (response.status === 401) {
      throw new Error('AUTH_401');
    }
    if (!response.ok) {
      const errorText = await response.text();
      console.error('[BG] API response error:', response.status, errorText);
      if (response.status === 404 || response.status === 403) {
        // Video unavailable or comments disabled
        return [];
      }
      throw new Error(`API error: ${response.status}`);
    }

    const data = await response.json();
    console.log('[BG] API returned', data.items?.length || 0, 'comments for', videoId);

    for (const item of (data.items || [])) {
      const snippet = item.snippet?.topLevelComment?.snippet;
      if (snippet) {
        const likeCount = snippet.likeCount || 0;
        console.log('[BG] Found comment with', likeCount, 'likes:', snippet.textDisplay?.substring(0, 50));
        comments.push({
          text: snippet.textDisplay || snippet.textOriginal || '',
          likes: likeCount
        });
      }
    }
  } catch (err) {
    console.error('[BG] API error for', videoId, err);
  }

  return comments;
}

// Fetch replies for a video (best-effort, used for reply likes)
async function fetchRepliesForVideo(videoId, token) {
  const replies = [];
  let pageToken = '';
  let pageCount = 0;
  const maxPages = 5;

  while (pageCount < maxPages) {
    const url = new URL('https://www.googleapis.com/youtube/v3/commentThreads');
    url.searchParams.set('part', 'snippet,replies');
    url.searchParams.set('videoId', videoId);
    url.searchParams.set('maxResults', '100');
    url.searchParams.set('textFormat', 'plainText');
    if (pageToken) url.searchParams.set('pageToken', pageToken);

    const response = await fetch(url.toString(), {
      headers: {
        'Authorization': `Bearer ${token}`,
        'Accept': 'application/json'
      }
    });

    if (response.status === 401) {
      throw new Error('AUTH_401');
    }
    if (!response.ok) {
      const errorText = await response.text();
      console.error('[BG] Replies list error:', response.status, errorText);
      if (response.status === 404 || response.status === 403) return replies;
      throw new Error(`API error: ${response.status}`);
    }

    const data = await response.json();
    for (const item of (data.items || [])) {
      const replyItems = item.replies?.comments || [];
      for (const reply of replyItems) {
        const snippet = reply.snippet;
        if (!snippet) continue;
        replies.push({
          text: snippet.textDisplay || snippet.textOriginal || '',
          likes: snippet.likeCount || 0
        });
      }
    }

    pageToken = data.nextPageToken;
    pageCount++;
    if (!pageToken) break;
    await new Promise(r => setTimeout(r, 200));
  }

  return replies;
}

// Fetch comments by comment ID (more reliable for likes)
async function fetchCommentsById(ids, token) {
  const comments = [];

  const url = new URL('https://www.googleapis.com/youtube/v3/comments');
  url.searchParams.set('part', 'snippet');
  url.searchParams.set('id', ids.join(','));
  url.searchParams.set('textFormat', 'plainText');

  const response = await fetch(url.toString(), {
    headers: {
      'Authorization': `Bearer ${token}`,
      'Accept': 'application/json'
    }
  });

  if (response.status === 401) {
    throw new Error('AUTH_401');
  }
  if (!response.ok) {
    const errorText = await response.text();
    console.error('[BG] Comments list error:', response.status, errorText);
    if (response.status === 404 || response.status === 403) {
      return [];
    }
    throw new Error(`API error: ${response.status}`);
  }

  const data = await response.json();
  for (const item of (data.items || [])) {
    const snippet = item.snippet;
    if (snippet) {
      comments.push({
        id: item.id,
        text: snippet.textDisplay || snippet.textOriginal || '',
        likes: snippet.likeCount || 0
      });
    }
  }

  return comments;
}

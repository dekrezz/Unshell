// Unshell Chat
// Copies an LLM conversation — the whole thread or just the last N exchanges,
// where one exchange is a user turn plus the assistant's reply.
//
// Two extraction paths, in this order:
//
// 1. The site's own conversation API, when it has one (claude.ai, chatgpt.com).
//    A chat is a *tree*, not a list: editing a message mid-thread grows a
//    second branch and leaves the old one behind in the database. The UI shows
//    a single root→leaf path, so we walk parents up from the active leaf and
//    export exactly what the user sees. Scraping the DOM cannot know this, and
//    virtualised transcripts drop everything off-screen anyway.
//
// 2. The rendered DOM, for everything else — Gemini, Grok, Perplexity,
//    DeepSeek, Copilot, Cursor, and self-hosted front-ends on localhost
//    (Open WebUI, LibreChat, LobeChat, AnythingLLM, Jan…). Known layouts are
//    matched first; unknown ones fall back to a role-detection heuristic, so a
//    front-end nobody has heard of still works if it labels its turns at all.
var UnshellChat = typeof UnshellChat !== 'undefined' ? UnshellChat : (function () {
  'use strict';

  const ROOT_PARENT = '00000000-0000-4000-8000-000000000000';
  const API_TIMEOUT = 12000;

  // Attributes and class fragments front-ends use to mark who is speaking.
  // Ordered by how explicit they are: an author-role attribute is a statement,
  // a class containing "user" is a hint.
  const ROLE_ATTRIBUTES = [
    'data-message-author-role',
    'data-message-role',
    'data-author-role',
    'data-role',
    'data-testid-role'
  ];

  const USER_HINTS = /(?:^|[-_ ])(?:user|human|you|me|query|prompt|request)(?:$|[-_ ])/i;
  const ASSISTANT_HINTS = /(?:^|[-_ ])(?:assistant|assistent|bot|ai|model|response|answer|reply|agent|gpt|claude|gemini|grok)(?:$|[-_ ])/i;

  let logger = { log() {}, error() {} };

  // ==========================================================================
  // SITE REGISTRY
  // ==========================================================================

  const SITES = [
    {
      id: 'claude',
      label: 'Claude',
      host: /(^|\.)claude\.ai$/i,
      thread: /^\/chat\/([0-9a-f-]{36})/i,
      api: fetchClaudeConversation
    },
    {
      id: 'chatgpt',
      label: 'ChatGPT',
      host: /(^|\.)(?:chatgpt\.com|chat\.openai\.com)$/i,
      thread: /^\/(?:c|g\/[^/]+\/c|share)\/([0-9a-zA-Z-]{16,})/i,
      api: fetchChatGptConversation,
      dom: { turn: 'article[data-testid^="conversation-turn"], [data-message-author-role]' }
    },
    {
      id: 'google-ai',
      label: 'Google AI Mode',
      // google.com, google.co.uk, google.de… all serve it from /search, and the
      // udm parameter is what separates the AI conversation from a plain result
      // page on the very same path. /ai and /aimode are the entry points.
      // Search itself only: any subdomain would also claim Gemini, which is
      // listed after this entry, and Docs and Gmail.
      host: /^(?:www\.)?google\.[a-z]{2,3}(?:\.[a-z]{2})?$/i,
      thread: /^\/(?:search|ai(?:mode)?)(?:\/|$)/i,
      query: isGoogleAiModeRoute,
      extract: extractGoogleAiMode
    },
    {
      id: 'gemini',
      label: 'Gemini',
      host: /(^|\.)gemini\.google\.com$/i,
      thread: /^\/(?:app|share)\//i,
      dom: { user: 'user-query, .user-query-container', assistant: 'model-response, message-content.model-response-text' }
    },
    {
      id: 'grok',
      label: 'Grok',
      host: /(^|\.)(?:grok\.com|x\.ai)$/i,
      thread: /^\/(?:chat|c|share)\//i
    },
    {
      id: 'perplexity',
      label: 'Perplexity',
      host: /(^|\.)perplexity\.ai$/i,
      thread: /^\/(?:search|page)\//i
    },
    {
      id: 'deepseek',
      label: 'DeepSeek',
      host: /(^|\.)(?:deepseek\.com|chat\.deepseek\.com)$/i,
      thread: /^\/a\/chat\//i
    },
    {
      id: 'copilot',
      label: 'Copilot',
      host: /(^|\.)copilot\.microsoft\.com$/i,
      thread: /^\/(?:chats?|c)\//i
    },
    {
      id: 'mistral',
      label: 'Le Chat',
      host: /(^|\.)chat\.mistral\.ai$/i,
      thread: /^\/chat\//i
    },
    {
      id: 'cursor',
      label: 'Cursor',
      host: /(^|\.)cursor\.(?:com|sh)$/i,
      thread: /^\/(?:agents?|chat|dashboard)/i
    },
    {
      id: 'openwebui',
      label: 'Local chat',
      // Self-hosted front-ends sit on a loopback port (Open WebUI 8080,
      // LibreChat 3080, LobeChat 3210, Jan 1337, …). The port is not a
      // reliable identifier, so any local origin is a candidate and the DOM
      // decides whether there is a conversation on it.
      host: /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|.*\.local)$/i,
      thread: /.*/
    }
  ];

  function getSite(location) {
    const loc = location || window.location;
    return SITES.find(site => site.host.test(loc.hostname)) || null;
  }

  function isThreadUrl(site, location) {
    const loc = location || window.location;
    if (site.thread && !site.thread.test(loc.pathname)) return false;
    // Some surfaces live on a path they share with something else entirely and
    // are told apart by the query string.
    if (site.query && !site.query(loc.search || '', loc.pathname || '')) return false;
    return true;
  }

  // ==========================================================================
  // CONVERSATION APIS
  // ==========================================================================

  async function fetchJson(url, options) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), API_TIMEOUT);
    try {
      const response = await fetch(url, Object.assign({
        credentials: 'include',
        headers: { Accept: 'application/json' },
        signal: controller.signal
      }, options || {}));
      if (!response.ok) throw new Error(`HTTP ${response.status} from ${url}`);
      const type = response.headers.get('content-type') || '';
      if (!type.includes('json')) throw new Error(`Expected JSON, got "${type || 'unknown'}"`);
      return await response.json();
    } finally {
      clearTimeout(timer);
    }
  }

  // Walk parents from the active leaf back to the root. Anything the user
  // edited away hangs off a sibling branch and is correctly skipped.
  function walkActiveBranch(byId, leafId, parentOf) {
    const chain = [];
    const seen = new Set();
    let id = leafId;
    while (id && byId.has(id) && !seen.has(id)) {
      seen.add(id);
      const node = byId.get(id);
      chain.push(node);
      id = parentOf(node);
    }
    return chain.reverse();
  }

  async function fetchClaudeConversation(location) {
    const conversationId = location.pathname.split('/').pop();
    const orgs = await fetchJson('/api/organizations');
    if (!Array.isArray(orgs) || !orgs.length) throw new Error('No Claude organization on this session');
    const orgId = orgs[0].uuid;
    // rendering_mode=messages is what carries the `content` array; with `raw`
    // the field is absent entirely and everything collapses into a flat
    // `text`, where the server has already flattened thinking into the answer
    // and replaced every tool block with "This block is not supported on your
    // current device yet". render_all_tools=true is what turns those
    // placeholders back into real tool_use/tool_result blocks. tree=True stays:
    // without it this conversation loses 31 of its 429 messages.
    const data = await fetchJson(
      `/api/organizations/${orgId}/chat_conversations/${conversationId}` +
      '?tree=True&rendering_mode=messages&render_all_tools=true'
    );

    const all = data.chat_messages || [];
    if (!all.length) return null;
    const byId = new Map(all.map(m => [m.uuid, m]));

    let leafId = data.current_leaf_message_uuid;
    if (!leafId || !byId.has(leafId)) {
      // Older payloads omit the pointer; the newest message is the leaf.
      leafId = all.slice().sort((a, b) => new Date(b.created_at) - new Date(a.created_at))[0].uuid;
    }

    const chain = walkActiveBranch(byId, leafId, (m) => (m.parent_message_uuid === ROOT_PARENT ? null : m.parent_message_uuid));
    logger.log('Claude conversation fetched', { total: all.length, active: chain.length });

    return {
      title: data.name || conversationId,
      messages: chain.map(m => ({
        role: m.sender === 'human' ? 'user' : 'assistant',
        text: claudeMessageText(m),
        time: m.created_at || ''
      })).filter(m => m.text)
    };
  }

  // One message can hold several text blocks, thinking before *and* after the
  // answer, and any number of tool round-trips — so the blocks are rendered in
  // their own order rather than grouped by kind, which is also the order the
  // site shows them in.
  function claudeMessageText(message) {
    const blocks = Array.isArray(message.content) ? message.content : [];
    if (blocks.length) {
      const parts = blocks.map(claudeBlockMarkdown).filter(Boolean);
      const files = claudeFileList(message);
      if (files) parts.push(files);
      return parts.join('\n\n').trim();
    }
    // Only reached on payload shapes that carry no content array at all.
    const flat = String(message.text || '').trim();
    const files = claudeFileList(message);
    return files ? `${flat}\n\n${files}`.trim() : flat;
  }

  function claudeBlockMarkdown(block) {
    if (!block || !block.type) return '';
    if (block.type === 'text') return String(block.text || '').trim();
    if (block.type === 'thinking') return claudeThinking(block);
    if (block.type === 'tool_use') return claudeToolUse(block);
    if (block.type === 'tool_result') return claudeToolResult(block);
    return '';
  }

  // The site keeps reasoning behind a disclosure, so the export does too: it is
  // context, not the answer, and inlining it is what made the two run together.
  function claudeThinking(block) {
    if (block.hidden || block.thinking_hidden) return '';
    const text = String(block.thinking || '').trim();
    if (!text) return '';
    const steps = Array.isArray(block.summaries)
      ? block.summaries.map(s => (s && s.summary) || '').filter(Boolean)
      : [];
    const label = steps.length ? steps[0] : 'Thinking';
    // Any further steps belong in the body as their own lines rather than in
    // the title: joined into one summary they ran to nearly 200 characters.
    const rest = steps.length > 1
      ? steps.slice(1).map(step => `- ${step}`).join('\n') + '\n\n'
      : '';
    const truncated = block.cut_off || block.truncated ? '\n\n_(cut off)_' : '';
    return `<details>\n<summary>${label}</summary>\n\n${rest}${text}${truncated}\n\n</details>`;
  }

  // A tool call is a labelled step on the page, not a JSON payload. The label
  // the site prints is in `message`, and `display_content` is the code block it
  // renders — both are used before falling back to guessing at `input`.
  function claudeToolUse(block) {
    const label = String(block.message || block.name || 'Tool').trim();
    const display = block.display_content;
    if (display && display.type === 'code_block' && display.code) {
      return `**${label}**\n\n${fence(String(display.code), display.language || '')}`;
    }
    const input = block.input || {};
    if (typeof input.query === 'string' && input.query) {
      return `**${label}**: ${inlineCode(input.query)}`;
    }
    // Artifacts are expected to arrive here as input.content with a title and a
    // language. No conversation checked so far contains one, so this branch is
    // written from the documented shape and has never run against real data.
    const command = typeof input.command === 'string' ? input.command : '';
    const content = typeof input.content === 'string' ? input.content : '';
    const body = content || command;
    if (body) {
      const language = typeof input.language === 'string' ? input.language : '';
      const title = typeof input.title === 'string' && input.title ? ` — ${input.title}` : '';
      return `**${label}${title}**\n\n${fence(body, language)}`;
    }
    // Nothing recognisable: keep the shape rather than pretend it was empty.
    return `**${label}**\n\n${fence(JSON.stringify(input, null, 2), 'json')}`;
  }

  function claudeToolResult(block) {
    const items = Array.isArray(block.content) ? block.content : [];
    const failed = block.is_error ? ' (failed)' : '';

    // Search results are a list of sources, which is how the page shows them.
    const sources = items.filter(item => item && item.type === 'knowledge' && item.url);
    if (sources.length) {
      const lines = sources.map(item => {
        const site = (item.metadata && item.metadata.site_name) || '';
        const title = String(item.title || item.url).trim();
        return `- [${title}](${item.url})${site ? ` — ${site}` : ''}`;
      });
      return `**Sources${failed}**\n\n${lines.join('\n')}`;
    }

    const texts = items.filter(item => item && item.type === 'text' && item.text)
      .map(item => String(item.text));
    if (!texts.length) return '';

    // A shell result arrives as a JSON envelope; the useful part is the output,
    // not the wrapper.
    const rendered = texts.map(text => {
      const shell = parseShellResult(text);
      if (!shell) return fence(text, '');
      const out = [];
      if (shell.stdout) out.push(fence(shell.stdout.replace(/\n$/, ''), ''));
      if (shell.stderr) out.push(`_stderr_\n\n${fence(shell.stderr.replace(/\n$/, ''), '')}`);
      if (!out.length) out.push(`_exit code ${shell.returncode}, no output_`);
      return out.join('\n\n');
    });
    return `**Result${failed}**\n\n${rendered.join('\n\n')}`;
  }

  function parseShellResult(text) {
    if (!/^\s*\{/.test(text)) return null;
    try {
      const parsed = JSON.parse(text);
      if (parsed && (typeof parsed.stdout === 'string' || typeof parsed.stderr === 'string')) {
        return { stdout: parsed.stdout || '', stderr: parsed.stderr || '', returncode: parsed.returncode };
      }
    } catch (error) {
      return null;
    }
    return null;
  }

  // Images and files attached to a turn were dropped entirely before this.
  function claudeFileList(message) {
    const files = Array.isArray(message.files) ? message.files : [];
    const attachments = Array.isArray(message.attachments) ? message.attachments : [];
    const lines = [];
    files.forEach(file => {
      const name = String((file && (file.file_name || file.file_uuid)) || 'file').trim();
      const url = file && (file.preview_url || file.thumbnail_url);
      const kind = file && file.file_kind === 'image' ? 'image' : 'attached';
      // Deliberately a link, not an embedded image: these URLs are private
      // endpoints that need the session cookie, so an inline image would be a
      // broken picture in every reader — including this user's other browser.
      lines.push(url ? `- ${kind}: [${name}](${url})` : `- ${kind}: ${name}`);
    });
    attachments.forEach(attachment => {
      const name = String((attachment && (attachment.file_name || attachment.name)) || 'attachment').trim();
      lines.push(`- attached: ${name}`);
    });
    return lines.length ? lines.join('\n') : '';
  }

  // Inline code needs the same treatment as a fence: a query with a backtick in
  // it would otherwise close the span early and spill into the sentence.
  function inlineCode(text) {
    const body = String(text);
    const runs = body.match(/`+/g) || [];
    const marker = '`'.repeat(runs.reduce((max, run) => Math.max(max, run.length), 0) + 1);
    const pad = /^`|`$/.test(body) ? ' ' : '';
    return `${marker}${pad}${body}${pad}${marker}`;
  }

  // A fence long enough to survive whatever backticks are inside it.
  function fence(body, language) {
    const runs = String(body).match(/`{3,}/g) || [];
    const marker = '`'.repeat(runs.reduce((max, run) => Math.max(max, run.length), 2) + 1);
    return `${marker}${language || ''}\n${String(body)}\n${marker}`;
  }

  async function fetchChatGptConversation(location) {
    const match = location.pathname.match(/([0-9a-zA-Z-]{16,})$/);
    if (!match) return null;
    const conversationId = match[1];

    // The backend wants the session's bearer token, not just the cookie.
    const session = await fetchJson('/api/auth/session');
    const token = session && session.accessToken;
    if (!token) throw new Error('No ChatGPT session token (signed out?)');

    const data = await fetchJson(`/backend-api/conversation/${conversationId}`, {
      headers: { Accept: 'application/json', Authorization: `Bearer ${token}` }
    });

    const mapping = data.mapping || {};
    const byId = new Map(Object.entries(mapping));
    const leafId = data.current_node || [...byId.keys()].pop();
    const chain = walkActiveBranch(byId, leafId, (node) => node.parent);
    logger.log('ChatGPT conversation fetched', { total: byId.size, active: chain.length });

    const messages = chain.map(node => node.message).filter(Boolean).map(message => {
      const role = message.author && message.author.role;
      if (role !== 'user' && role !== 'assistant') return null; // system/tool noise
      const parts = (message.content && message.content.parts) || [];
      const text = parts
        .map(part => (typeof part === 'string' ? part : (part && part.text) || ''))
        .join('\n\n')
        .trim();
      if (!text) return null;
      return {
        role,
        text,
        time: message.create_time ? new Date(message.create_time * 1000).toISOString() : ''
      };
    }).filter(Boolean);

    return { title: data.title || conversationId, messages };
  }

  // ==========================================================================
  // DOM EXTRACTION
  // ==========================================================================

  function roleFromAttributes(element) {
    for (const attribute of ROLE_ATTRIBUTES) {
      const value = element.getAttribute && element.getAttribute(attribute);
      if (!value) continue;
      const normalized = value.toLowerCase();
      if (/user|human/.test(normalized)) return 'user';
      if (/assistant|model|bot|ai/.test(normalized)) return 'assistant';
    }
    return null;
  }

  function roleFromHints(element) {
    const haystack = [
      element.tagName.toLowerCase(),
      typeof element.className === 'string' ? element.className : '',
      element.getAttribute('data-testid') || '',
      element.getAttribute('aria-label') || ''
    ].join(' ');
    if (USER_HINTS.test(haystack)) return 'user';
    if (ASSISTANT_HINTS.test(haystack)) return 'assistant';
    return null;
  }

  // The selector tier the page's turns answer to. A copy picks it once: a
  // stretch of a scrolled thread with fewer role-marked turns mounted must not
  // be read by a different tier than the rest. On a known chat host's thread
  // one turn is enough: a virtualised thread may mount only the tall one in
  // view.
  function turnSelector(known) {
    const tiers = [
      [ROLE_ATTRIBUTES.map(a => `[${a}]`).join(', '), 2],
      ['article[data-testid*="turn"], [data-testid*="message"], user-query, model-response, ' +
        '[class*="message-row"], [class*="chat-message"], [class*="message-bubble"], ' +
        '[class*="user-message"], [class*="assistant-message"], [class*="ChatMessage"], ' +
        // Self-hosted front-ends often label nothing but the bubble itself.
        '[class*="chat-bubble"], [class*="chatBubble"], [class*="message-item"], [class*="messageItem"]', 2],
      // Last resort for unknown UIs: repeated sibling bubbles under one parent.
      // Requiring several of them keeps articles and comment lists out.
      ['[class*="bubble"], [class*="msg"], [class*="turn"]', 4]
    ];
    const tier = tiers.find(([selector, least]) => document.querySelectorAll(selector).length >= least) ||
      (known && tiers.slice(0, 2).find(([selector]) => document.querySelector(selector)));
    return tier ? tier[0] : '';
  }

  // The turns mounted right now under root, in page order. Anything that
  // holds another candidate is a wrapper: we want leaves.
  function collectTurns(selector, root = document) {
    if (!selector) return [];
    return Array.from(root.querySelectorAll(selector)).filter(node => !node.querySelector(selector));
  }

  function describeTurn(el) {
    const role = roleFromAttributes(el) || roleFromHints(el);
    return { el, role, key: `${role}\n${compactText(el.textContent)}` };
  }

  // Whether a turn's element is still on the page showing that turn. A
  // virtualised list may drop the element or reuse it for another turn.
  function shows(turn) {
    return turn.el.isConnected && describeTurn(turn.el).key === turn.key;
  }

  // A turn seen again is the same turn: the same element, or, once the page
  // has dropped or reused that element, the same speaker and text. Two
  // identical turns that are both on the page are two turns. The newest turn
  // may still be growing, so it also matches a sighting that extends it.
  function sameTurn(a, b, last) {
    return (a.el === b.el || !shows(a)) && (a.key === b.key || (last && b.key.startsWith(a.key)));
  }

  const CHANGED_WHILE_READING = 'messages changed while the chat was being read (is a reply still being written?), so some may be missing or repeated';

  async function extractFromDom(site, createTurndown, settings, deadline) {
    const known = !!site && isThreadUrl(site, window.location);
    const selector = turnSelector(known);
    const start = collectTurns(selector);
    if (start.length < (known ? 1 : 2)) return null;

    // The scroller the thread's turns sit in: a composer or a sidebar item
    // that matches the selector sits outside it, and a sidebar list can
    // outnumber the screenful of turns a virtualised thread mounts. Turns
    // with a speaker vote when any have one; a turn with no scroller only
    // counts when none has one.
    const voters = start.some(el => describeTurn(el).role) ? start.filter(el => describeTurn(el).role) : start;
    const votes = new Map();
    voters.forEach(el => {
      const node = threadScroller(el);
      if (node) votes.set(node, (votes.get(node) || 0) + 1);
    });
    const scroller = votes.size ? Array.from(votes).sort((a, b) => b[1] - a[1])[0][0] : null;
    const root = scroller || document;

    const kept = [];
    let changed = false;
    const refresh = (turn, seen) => {
      if (turn.key !== seen.key) {
        turn.key = seen.key;
        turn.clone = seen.el.cloneNode(true);
        changed = true;
      }
      turn.el = seen.el;
      return turn;
    };
    const visit = () => {
      const before = kept.length;
      const mounted = collectTurns(selector, root).map(describeTurn);
      // Kept turns still on the page take the page's order, so a turn mounted
      // between two of them lands in its place. Only what the page dropped
      // or rebuilt is laid over by text.
      const onPage = new Map(mounted.map(turn => [turn.el, turn]));
      // A kept turn whose element now shows other text (a ticking relative
      // time, a body rendered late, a reply rewritten as it streams) is still
      // that turn, unless its own text is still on the page or the element
      // moved past the next kept turn: then the page reused the element.
      const keys = new Set(mounted.map(turn => turn.key));
      let cut = kept.length;
      while (cut && onPage.has(kept[cut - 1].el)) {
        const turn = kept[cut - 1];
        const seen = onPage.get(turn.el);
        if (!sameTurn(turn, seen, cut === kept.length) && (keys.has(turn.key) ||
            (cut < kept.length && mounted.indexOf(seen) > mounted.indexOf(onPage.get(kept[cut].el))))) break;
        cut--;
      }
      const live = new Map(kept.splice(cut).map(turn => [turn.el, turn]));
      const stretch = mounted.map(seen => live.has(seen.el) ? refresh(live.get(seen.el), seen) : seen);
      const first = stretch.findIndex(turn => live.has(turn.el));
      // A kept turn the page keeps mounted away from its place (a pinned or
      // focused item) is already kept.
      const held = new Map(kept.map(turn => [turn.el, turn.key]));
      const fresh = (first < 0 ? stretch : stretch.slice(0, first)).filter(seen => held.get(seen.el) !== seen.key);
      const head = kept.length;
      const overlap = mergeTurns(kept, fresh, (a, b) => sameTurn(a, b, a === kept[kept.length - 1]), refresh);
      if (first >= 0) {
        // What the kept tail does not continue lands before the live turns,
        // in the middle of what was read.
        if (head && overlap < fresh.length) changed = true;
        kept.push(...stretch.slice(first));
      } else if (before && fresh.length && !overlap) changed = true;
      // Copied while mounted: an element that leaves the page is gone or reused.
      kept.forEach(turn => { if (!turn.clone) turn.clone = turn.el.cloneNode(true); });
      return kept.length - before;
    };

    let history = 'complete';
    if (scroller) {
      const startKeys = start.filter(el => scroller.contains(el)).map(el => describeTurn(el).key);
      // History stops loading once the range is covered. Only a chat that
      // keeps its turns mounted can prove that: a virtualised one never shows
      // more than a screenful.
      const range = resolveRange(settings);
      const need = range.mode === 'all' || start.some(el => turnTimestamp(el)) ? Infinity : resolveLimit(settings);
      const enough = () => collectTurns(selector, scroller).filter(el => describeTurn(el).role === 'user').length > need;
      await keepPlace(scroller, async () => {
        history = await loadHistory(scroller, selector, enough, Date.now() + HISTORY_SHARE * (deadline - Date.now()));
        // One read takes a thread whose turns run without a gap from its
        // top, on screen now, to its end, on screen after a jump that mounts
        // or drops nothing. Anything else is walked.
        const atTop = collectTurns(selector, scroller);
        const span = turnSpan(scroller, atTop);
        let whole = !!span && span.above < scroller.clientHeight;
        if (whole) {
          scroller.scrollTop = scrollRange(scroller)[1];
          await sleep(STEP_WAIT);
          const atEnd = collectTurns(selector, scroller);
          const end = turnSpan(scroller, atEnd);
          whole = !!end && scroller.scrollHeight - end.reach < scroller.clientHeight &&
            atEnd.length === atTop.length && atEnd.every((el, i) => el === atTop[i]);
        }
        if (whole) visit();
        else await walkDown(scroller, visit, deadline, (site && site.label) || window.location.hostname);
      });
      const seen = new Set(kept.map(turn => turn.key));
      if (!startKeys.every(key => seen.has(key))) changed = true;
    } else {
      visit();
    }

    const messages = [];
    kept.forEach((turn, index) => {
      // Nothing labelled: chats alternate, and the first turn is the user's.
      // Better than dropping the transcript.
      const role = turn.role || (index % 2 === 0 ? 'user' : 'assistant');
      const text = turnToMarkdown(turn.clone, createTurndown);
      if (text) messages.push({ role, text, time: turnTimestamp(turn.clone) });
    });

    if (messages.length < 2) return null;
    logger.log('Chat extracted from DOM', { site: site ? site.id : 'generic', turns: messages.length, history });
    return {
      title: document.title.replace(/\s*[|·—-]\s*(?:ChatGPT|Claude|Gemini|Grok|Perplexity|DeepSeek|Copilot).*$/i, '').trim(),
      messages,
      olderMissing: history !== 'complete',
      incomplete: changed ? CHANGED_WHILE_READING : ''
    };
  }

  function turnToMarkdown(turn, createTurndown) {
    const clone = turn.cloneNode(true);
    // Action rails ("Copy", "Regenerate", "Good response") are chrome, not
    // conversation, and they end up inline in the text otherwise.
    clone.querySelectorAll('button, [role="button"], svg, script, style, [aria-hidden="true"]').forEach(node => node.remove());
    if (createTurndown) {
      try {
        return createTurndown().turndown(clone.innerHTML).trim();
      } catch (error) {
        logger.error('Turndown failed on a chat turn', error);
      }
    }
    return (clone.textContent || '').trim();
  }

  function turnTimestamp(turn) {
    const time = turn.querySelector('time[datetime]');
    if (time) return time.getAttribute('datetime');
    const attribute = turn.getAttribute('data-timestamp') || turn.getAttribute('data-time');
    return attribute || '';
  }

  // Google's AI Mode is a conversation that does not look like one in the DOM:
  // there are no author-role attributes, no per-turn elements, and the class
  // names are build hashes that change without notice. Two things are stable —
  // the question is in the URL's q parameter, and the answer is Google's own
  // result column, data-container-id="main-col", which has been that for years.
  //
  // Signed out, the surface allows exactly one exchange. Signed in, a follow-up
  // is a new result column, not a continuation of the first: the question is a
  // level-2 heading outside that column, and the answer is the next
  // data-container-id="main-col". Headings inside a column are the answer's
  // own sections. A long thread also unmounts turns that are scrolled away, so
  // the copy walks the scroller and keeps every turn it meets.

  // AI Mode is /search?udm=50, on the same path as every ordinary search, and
  // /ai or /aimode as an entry point. A conversation route also names *which*
  // conversation — a question (q) or a saved thread (mtid) — so the empty AI
  // Mode home, where there is nothing to copy, is not offered as one. mstk is
  // not a name: it reads as a per-session token, and mtid already names the
  // thread.
  function isGoogleAiModeRoute(search, pathname) {
    const params = new URLSearchParams(search || '');
    const named = !!(compactText(params.get('q')) || params.get('mtid'));
    if (/^\/ai(?:mode)?(?:\/|$)/i.test(pathname || '')) return named;
    return params.get('udm') === '50' && named;
  }

  // Thrown when a page is the extractor's and it cannot read it. The message
  // is written for the person who pressed the button, so content.js hands it
  // to the popup as it is rather than as the generic failure.
  function extractionError(message) {
    const error = new Error(message);
    error.verbatim = true;
    return error;
  }

  function compactText(value) {
    return String(value || '').replace(/\s+/g, ' ').trim();
  }

  function googleTurnHeadings(main) {
    const headings = Array.from(
      main.querySelectorAll('h1, h2, h3, h4, [role="heading"]')
    );
    return headings
      .map(node => ({ node, level: googleHeadingLevel(node) }))
      .filter(entry => entry.level === 2 || entry.level === 3);
  }

  function googleHeadingLevel(node) {
    const explicit = node.getAttribute('aria-level');
    if (explicit) return Number(explicit);
    const match = /^H([1-6])$/.exec(node.tagName || '');
    return match ? Number(match[1]) : 0;
  }

  // A question heading reads "You said: <question>", in the page's language.
  // A short prefix before a colon is not proof of a label, because a question
  // can hold its own ("Python: which library reads TOML?"), so the label is cut
  // only where the page proves it is one: a question that is, whole, the one
  // in the address bar proves there is no label on this page; otherwise the
  // label is the prefix every question shares, the prefix in front of the
  // question in the address bar, or the English label itself. A lone question
  // on a saved thread in another language has none of these and keeps its
  // label — a stray label is noise, a cut question is lost text.
  const GOOGLE_LABEL = /^([^:：]{1,24})[:：]\s*([\s\S]+)$/;
  const GOOGLE_ENGLISH_LABEL = /^you (?:said|asked)$/i;

  function stripGoogleLabels(texts, query) {
    const asked = compactText(query).toLowerCase();
    if (asked && texts.some(text => text.toLowerCase() === asked)) return texts.slice();

    const parts = texts.map(text => GOOGLE_LABEL.exec(text));
    const labels = parts.map(match => (match ? match[1].trim() : ''));
    let label = '';
    if (texts.length > 1 && labels[0] && labels.every(each => each === labels[0])) label = labels[0];
    if (!label && asked) {
      const index = parts.findIndex(match => match && match[2].trim().toLowerCase() === asked);
      if (index !== -1) label = labels[index];
    }

    return texts.map((text, index) => {
      const match = parts[index];
      if (!match) return text;
      if ((label && labels[index] === label) || GOOGLE_ENGLISH_LABEL.test(labels[index])) {
        return match[2].trim();
      }
      return text;
    });
  }

  // Google closes every answer with the same handful of controls. They are
  // buttons and status lines rather than prose, and they are localised, so they
  // are matched by what they are — a control, a file counter, a copy status —
  // rather than by their wording.
  const GOOGLE_FURNITURE = /^(copied to clipboard|failed to copy|show all|\d+ files?|shared|transcribing)/i;

  function googleAnswerFromNodes(nodes, createTurndown) {
    const holder = document.createElement('div');
    for (const node of nodes) holder.appendChild(node.cloneNode(true));

    holder.querySelectorAll('button, [role="button"], img[src^="data:"]').forEach(n => n.remove());
    // Status lines Google leaves behind after its buttons are gone.
    holder.querySelectorAll('div, span, p').forEach(n => {
      if (n.children.length === 0 && GOOGLE_FURNITURE.test((n.textContent || '').trim())) n.remove();
    });

    let markdown = '';
    try {
      markdown = createTurndown ? createTurndown().turndown(holder.innerHTML) : holder.textContent;
    } catch (error) {
      logger.error('Turndown failed on an AI Mode turn', error);
      markdown = holder.textContent;
    }
    return String(markdown || '')
      .split('\n')
      .filter(line => !GOOGLE_FURNITURE.test(line.trim()))
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  // A follow-up is not appended to the first column. Google mounts a new
  // main-col for it, and the question is a level-2 heading *outside* that
  // column — the headings inside a column are the answer's own sections.
  // querySelector would keep the first column and drop every turn after it.
  function googleQuestionHeadings() {
    return Array.from(document.querySelectorAll('h1, h2, h3, h4, [role="heading"]'))
      .filter(node => !node.closest('[data-container-id="main-col"]'))
      .map(node => ({ node, level: googleHeadingLevel(node) }))
      .filter(entry => entry.level === 2);
  }

  function columnAfter(question, nextQuestion, columns) {
    return columns.find(column => {
      const afterQuestion = question.compareDocumentPosition(column) & Node.DOCUMENT_POSITION_FOLLOWING;
      if (!afterQuestion) return false;
      if (!nextQuestion) return true;
      return nextQuestion.compareDocumentPosition(column) & Node.DOCUMENT_POSITION_PRECEDING;
    }) || null;
  }

  // Copy Chat on a chat read from the page walks the thread: older turns load
  // only when it reaches its top, and a long thread unmounts the turns that
  // are off screen. The whole copy, an API attempt before it included, has
  // WALK_BUDGET; content.js waits that much longer for a chat copy.
  const WALK_BUDGET = 45000;
  // Loading history may take this share of what is left, so a slow site still
  // leaves time to read what did load.
  const HISTORY_SHARE = 0.6;
  // A round at the top that brings nothing within the wait, twice in a row, is
  // the start of the chat. The wait grows to twice the slowest load seen.
  const HISTORY_WAIT = 1500;
  const HISTORY_IDLE_ROUNDS = 2;
  const POLL = 100;
  const STEP_WAIT = 100;
  const LOADERS = '[aria-busy="true"], [role="progressbar"]';

  function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  // [top, end] of a scroller's scrollTop. A column-reverse scroller is at 0 at
  // its end and goes negative toward its top.
  function scrollRange(node) {
    const span = Math.max(0, node.scrollHeight - node.clientHeight);
    return window.getComputedStyle(node).flexDirection === 'column-reverse' ? [-span, 0] : [0, span];
  }

  function threadScroller(anchor) {
    let node = anchor && anchor.parentElement;
    while (node && node !== document.documentElement) {
      const style = window.getComputedStyle(node);
      if (/(auto|scroll)/.test(style.overflowY) && node.scrollHeight > node.clientHeight + 40) return node;
      node = node.parentElement;
    }
    const root = document.scrollingElement;
    if (root && root.scrollHeight > root.clientHeight + 40) return root;
    return null;
  }

  // Runs work with the scroller jumping instantly (a stylesheet's smooth
  // scrolling turns each write into an animation the walk outruns), then puts
  // the reader back. The place is kept as the distance from the end: history
  // loaded above it moves scrollTop, not the end.
  async function keepPlace(scroller, work) {
    const fromEnd = scrollRange(scroller)[1] - scroller.scrollTop;
    const behavior = scroller.style.scrollBehavior;
    scroller.style.scrollBehavior = 'auto';
    try {
      return await work();
    } finally {
      scroller.scrollTop = scrollRange(scroller)[1] - fromEnd;
      scroller.style.scrollBehavior = behavior;
    }
  }

  // Where the top of a scroller's content is on screen. The document's
  // scroller moves its own box as it scrolls; an inner one does not.
  function contentTop(scroller) {
    const box = scroller.getBoundingClientRect().top;
    return scroller === document.scrollingElement ? box : box - (scroller.scrollTop - scrollRange(scroller)[0]);
  }

  // How the turns sit in the thread's content: the space above the first and
  // the bottom of the last. Null when a turn has no box (no layout) or a gap
  // between two turns exceeds the usual spacing by the shortest turn's
  // height, since an unmounted turn could sit there. The usual spacing is what
  // three gaps in four stay within: a thread may alternate a tight gap and a
  // wide one (an action rail under each reply). Fewer than four gaps are too
  // few to tell, and count as none.
  function turnSpan(scroller, turns) {
    const boxes = turns.map(el => el.getBoundingClientRect()).sort((a, b) => a.top - b.top);
    if (!boxes.length || boxes.some(box => !box.height)) return null;
    const least = Math.min(...boxes.map(box => box.height));
    const top = contentTop(scroller);
    let reach = boxes[0].bottom - top;
    const gaps = [];
    for (const box of boxes.slice(1)) {
      gaps.push(box.top - top - reach);
      reach = Math.max(reach, box.bottom - top);
    }
    gaps.sort((a, b) => a - b);
    const usual = gaps.length < 4 ? 0 : gaps[Math.ceil(gaps.length * 3 / 4) - 1];
    if (gaps.length && gaps[gaps.length - 1] - usual >= least) return null;
    return { above: boxes[0].top - top, reach };
  }

  // Older turns load when the thread reaches its top. Each round goes back to
  // the top and waits for history: the first turn changing, or moving down
  // in the thread as turns arrive above it. A reply growing at the bottom
  // moves neither. A page already at its top gets no scroll event to load
  // on, so the round first steps off it and back. A shown loader above the
  // first turn that was not on the page before the walk keeps the round
  // waiting. Returns 'complete', 'enough' (the range is covered) or 'cut'
  // (out of time, or the page would not go to its top).
  async function loadHistory(scroller, selector, enough, deadline) {
    const standing = new Set(scroller.querySelectorAll(LOADERS));
    const loading = () => {
      const first = collectTurns(selector, scroller)[0];
      return Array.from(scroller.querySelectorAll(LOADERS)).some(loader => !standing.has(loader) &&
        loader.checkVisibility() &&
        (!first || loader.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING));
    };
    // The first turn and its distance from the top of the thread's content.
    // A virtualised list may rebuild the element on any scroll, so the turn
    // is its text.
    const firstTurn = () => {
      const el = collectTurns(selector, scroller)[0];
      return el ? { key: describeTurn(el).key, at: el.getBoundingClientRect().top - contentTop(scroller) } : { key: '', at: 0 };
    };
    let patience = HISTORY_WAIT;
    for (let idle = 0; idle < HISTORY_IDLE_ROUNDS;) {
      if (enough()) return 'enough';
      const top = scrollRange(scroller)[0];
      const started = Date.now();
      if (scroller.scrollTop <= top) {
        scroller.scrollTop = top + 25;
        await sleep(POLL);
      }
      scroller.scrollTop = top;
      if (Math.abs(scroller.scrollTop - top) > 4) return 'cut';
      const before = firstTurn();
      let grew = false;
      while (!grew && (Date.now() - started < patience || loading())) {
        if (Date.now() >= deadline) return 'cut';
        await sleep(POLL);
        const now = firstTurn();
        grew = now.key !== before.key || now.at > before.at + 4;
      }
      if (grew) {
        idle = 0;
        patience = Math.max(patience, 2 * (Date.now() - started));
      } else {
        idle++;
      }
    }
    return 'complete';
  }

  // Walks from the top of the thread to its end and lets visit() read what is
  // mounted at each stop; visit() returns how many turns it added. A step is
  // 0.85 of the view, so each stop shares a turn with the one before. The
  // walk ends at the first stop that adds nothing once a step has reached
  // the end as it was then: a reply still being written keeps moving it. The
  // newest turns are at the end, so a walk that cannot get there copies
  // nothing, unless nothing past its first stop was new.
  async function walkDown(scroller, visit, deadline, label) {
    scroller.scrollTop = scrollRange(scroller)[0];
    let reached = false;
    let later = false;
    let grew = false;
    for (;;) {
      await sleep(STEP_WAIT);
      const added = visit();
      if (!added && reached) return;
      if (later && added) grew = true;
      later = true;
      if (Date.now() > deadline) {
        // No stop after the first added a turn: the page had every turn
        // mounted from the start, and the end only has to confirm it.
        if (!grew) {
          scroller.scrollTop = scrollRange(scroller)[1];
          await sleep(STEP_WAIT);
          if (!visit()) return;
        }
        throw extractionError(`${label}: this chat did not finish reading from the page in ${WALK_BUDGET / 1000} s, so the newest messages were not reached and nothing was copied.`);
      }
      const end = scrollRange(scroller)[1];
      const at = scroller.scrollTop;
      scroller.scrollTop = Math.min(end, at + Math.max(240, scroller.clientHeight * 0.85));
      if (scroller.scrollTop <= at && at < end - 4) {
        throw extractionError(`${label}: the page stopped scrolling ${Math.round(end - at)} px before the end of the chat, so the newest messages could not be read and nothing was copied.`);
      }
      reached = scroller.scrollTop >= end - 4;
    }
  }

  // The turns mounted right now, in page order. The question is kept as the
  // page writes it, label and all: whether a prefix is a label is decided once
  // the whole thread has been seen.
  function googleMountedTurns(createTurndown) {
    const columns = Array.from(document.querySelectorAll('[data-container-id="main-col"]'));
    const questions = googleQuestionHeadings();
    const turns = [];
    questions.forEach((entry, index) => {
      const question = compactText(entry.node.textContent);
      if (!question || GOOGLE_FURNITURE.test(question)) return;
      const next = questions[index + 1] && questions[index + 1].node;
      const column = columnAfter(entry.node, next, columns);
      turns.push({ question, answer: column ? googleAnswerMarkdown(column, createTurndown) : '' });
    });
    return turns;
  }

  // A turn whose column was not mounted yet has no answer, and matches the
  // same question with one. The newest answer may still be growing, so it
  // also matches a sighting that extends it.
  function sameGoogleTurn(a, b, last) {
    return a.question === b.question &&
      (!a.answer || !b.answer || a.answer === b.answer || (last && b.answer.startsWith(a.answer)));
  }

  // Each stop of the walk sees the stretch of the thread that is mounted. The
  // walk runs top to bottom, so a stretch begins inside the one before it or
  // right after it: it is laid over the longest tail of what is kept that it
  // continues, and only what runs past that tail is new. update() refreshes a
  // kept turn from its new sighting. Returns the overlap.
  function mergeTurns(kept, mounted, same, update) {
    let overlap = Math.min(kept.length, mounted.length);
    for (; overlap > 0; overlap--) {
      const start = kept.length - overlap;
      let continues = true;
      for (let i = 0; i < overlap && continues; i++) continues = same(kept[start + i], mounted[i]);
      if (continues) break;
    }
    const start = kept.length - overlap;
    for (let i = 0; i < overlap; i++) update(kept[start + i], mounted[i]);
    for (let i = overlap; i < mounted.length; i++) kept.push(mounted[i]);
    return overlap;
  }

  async function extractGoogleAiMode(createTurndown) {
    const query = compactText(new URLSearchParams(window.location.search).get('q'));
    const turns = [];
    // A question is not an identity: "continue" asked twice is two turns, so
    // a turn matches on its question and its answer.
    const visit = () => {
      const before = turns.length;
      const same = (a, b) => sameGoogleTurn(a, b, a === turns[turns.length - 1]);
      mergeTurns(turns, googleMountedTurns(createTurndown), same, (turn, seen) => {
        if (seen.answer) turn.answer = seen.answer;
      });
      return turns.length - before;
    };
    const scroller = threadScroller(document.querySelector('[data-container-id="main-col"]'));
    if (scroller) await keepPlace(scroller, () => walkDown(scroller, visit, Date.now() + WALK_BUDGET, 'Google AI Mode'));
    else visit();

    const questions = stripGoogleLabels(turns.map(turn => turn.question), query);
    const messages = [];
    turns.forEach((turn, index) => {
      messages.push({ role: 'user', text: questions[index], time: '' });
      if (turn.answer) messages.push({ role: 'assistant', text: turn.answer, time: '' });
    });

    // No per-turn headings: a build that dropped them. The question is in the
    // URL and every column still on the page is an answer, in order.
    let columns = [];
    if (!turns.length) {
      columns = Array.from(document.querySelectorAll('[data-container-id="main-col"]'));
      if (!columns.length) {
        throw extractionError(
          'Google AI Mode: no question or answer found on this page. Unshell reads each answer ' +
          'from Google\'s answer column ([data-container-id="main-col"]) and each question from the ' +
          'level-2 heading in front of it, and this page has neither. If a conversation is on ' +
          'screen, Google has changed its markup.'
        );
      }
      if (query) messages.push({ role: 'user', text: query, time: '' });
      columns.forEach(column => {
        const answer = googleAnswerMarkdown(column, createTurndown);
        if (answer) messages.push({ role: 'assistant', text: answer, time: '' });
      });
    }

    if (!messages.some(message => message.role === 'assistant')) {
      const found = turns.length
        ? `${turns.length} question${turns.length === 1 ? '' : 's'} but no answer text under ` +
          (turns.length === 1 ? 'it' : 'any of them')
        : `${columns.length} answer column${columns.length === 1 ? '' : 's'} ([data-container-id="main-col"]) ` +
          `but no answer text in ${columns.length === 1 ? 'it' : 'any of them'}`;
      throw extractionError(
        `Google AI Mode: found ${found}. If Google is still writing the reply, wait for it to finish and copy again.`
      );
    }

    logger.log('Google AI Mode captured', { turns: turns.length, messages: messages.length });

    return {
      title: query || document.title,
      messages
    };
  }

  // Google closes the answer column with its own furniture: a one-line "AI can
  // make mistakes" disclaimer, and after a thumbs-down a short feedback panel.
  // Both are localised — the disclaimer arrives in whatever language the IP
  // suggests — so they are recognised by shape rather than by phrase: a short
  // trailing block with no links, list, heading, table or code in it.
  //
  // The limits are deliberate. 120 characters keeps a real closing paragraph
  // (the answer's own "tell me more about X and I can be specific" runs well
  // past 200), and stopping after three blocks means a mistake trims a line or
  // two, never the answer.
  // Known remainder, measured rather than assumed: on a signed-out AI Mode page
  // two one-line notices survive this pass — the "AI can make mistakes"
  // disclaimer and one "a copy of this chat will be included" label. They sit
  // among the answer's own nodes rather than after them, so removing them by
  // position would mean guessing at the answer's last paragraph. About 90
  // characters out of 3,900; the panels that used to add 500 are gone.
  const FURNITURE_MAX_CHARS = 120;
  // Generous, because what is left after the panels are gone is a run of
  // one-line labels — a disclaimer, three copies of one notice, a thank-you —
  // and each is its own block. The 120-character rule is what protects the
  // answer, not this count.
  const FURNITURE_MAX_BLOCKS = 14;

  // The share row and the feedback panel are identified by where their links
  // point. Every string in them is translated; these hosts are not.
  const SHARE_AND_FEEDBACK_LINKS = [
    'a[href*="policies.google.com"]',
    'a[href*="support.google.com/legal"]',
    'a[href*="facebook.com/sharer"]',
    'a[href*="twitter.com/intent"]',
    'a[href*="x.com/intent"]',
    'a[href*="reddit.com/submit"]',
    'a[href*="api.whatsapp.com"]',
    'a[href*="wa.me"]',
    'a[href*="mail.google.com"]'
  ].join(', ');

  function isFurniture(element) {
    const text = (element.textContent || '').trim();
    if (!text || text.length > FURNITURE_MAX_CHARS) return false;
    // A formula is the answer's however short it is, and a display formula is
    // often the last thing an answer says.
    if (element.matches(GOOGLE_LATEX_MARK) || element.querySelector(GOOGLE_LATEX_MARK)) return false;
    return !element.querySelector('a, ul, ol, h1, h2, h3, h4, table, pre, code, img');
  }

  function trimGoogleFurniture(root) {
    // Walk the tail of the document rather than one branch of it: the closing
    // labels are not siblings of the answer, they are the last elements that
    // carry text, wherever they happen to hang.
    for (let removed = 0; removed < FURNITURE_MAX_BLOCKS; removed++) {
      const blocks = Array.from(root.querySelectorAll('*'))
        .filter(el => ownTextLength(el) > 0);
      const last = blocks[blocks.length - 1];
      if (!last) break;
      // Climb to the outermost element that still says only this much: the
      // label usually sits in two or three nested wrappers of its own.
      let block = last;
      while (block.parentElement && block.parentElement !== root &&
             (block.parentElement.textContent || '').trim() === (block.textContent || '').trim()) {
        block = block.parentElement;
      }
      // A list item, a line of code, a table cell or a quote is the answer's
      // own structure however short it is; Google's closing labels are none
      // of these. Stopping here keeps the last item of a short list.
      if (block.closest('ul, ol, dl, li, pre, code, table, blockquote')) break;
      if (!isFurniture(block)) break;
      // A short phrase inside a real paragraph (a bold span, a citation label)
      // has a parent that says much more than it does. A disclaimer's own
      // wrapper does not: climbing above already stopped at the whole label.
      const parentText = block.parentElement && block.parentElement !== root
        ? (block.parentElement.textContent || '').trim()
        : '';
      if (parentText.length > FURNITURE_MAX_CHARS && parentText !== (block.textContent || '').trim()) break;
      block.remove();
    }
  }

  function ownTextLength(element) {
    let length = 0;
    for (let i = 0; i < element.childNodes.length; i++) {
      const child = element.childNodes[i];
      if (child.nodeType === 3) length += (child.nodeValue || '').trim().length;
    }
    return length;
  }

  // The address bar carries a fresh tracking token on every load. In AI Mode
  // the citation is what names the conversation: the question (q) and, on a
  // saved thread, its id (mtid) — never an empty q=, which would cite a blank
  // search. mstk is left out: it reads as a per-session token, which has no
  // business in a document that is about to be pasted into a model, and mtid
  // already names the thread.
  function pageUrl() {
    try {
      const loc = new URL(window.location.href);
      const site = getSite(loc);
      if (site && site.id === 'google-ai' && isThreadUrl(site, loc)) {
        const params = loc.searchParams;
        const kept = [];
        if (params.get('udm')) kept.push('udm=' + encodeURIComponent(params.get('udm')));
        if (compactText(params.get('q'))) kept.push('q=' + encodeURIComponent(params.get('q')));
        if (params.get('mtid')) kept.push('mtid=' + encodeURIComponent(params.get('mtid')));
        return loc.origin + loc.pathname + '?' + kept.join('&');
      }
    } catch (error) {
      // A URL the browser handed us and still could not parse: keep it whole.
    }
    return window.location.href;
  }

  // Citation chips are an empty link (the icon) next to a button that says
  // the source name. Left alone, Turndown writes [](/goto?url=…), and the
  // token in that path is not an address. The name the pill already shows is.
  // The pill is only the chip when every child is the empty link, a button, or
  // hidden decoration. Anything else means the link sits inside the sentence,
  // and replacing the parent would delete the words around it.
  function isChipOnly(pill, link) {
    const children = pill.childNodes;
    for (let i = 0; i < children.length; i++) {
      const node = children[i];
      if (node === link) continue;
      if (node.nodeType === 8) continue;
      if (node.nodeType === 3 && !(node.nodeValue || '').trim()) continue;
      if (node.nodeType === 1 && (node.getAttribute('aria-hidden') === 'true' || node.tagName === 'BUTTON')) continue;
      return false;
    }
    return true;
  }

  function replaceCitationChips(clone) {
    clone.querySelectorAll('a[href*="goto?url="]').forEach(link => {
      if ((link.textContent || '').trim()) return;
      const pill = link.parentElement;
      const aria = (link.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
      let label = aria;
      let host = link;
      if (pill && pill !== clone && isChipOnly(pill, link)) {
        label = (pill.innerText || '').replace(/\s+/g, ' ').trim() || aria;
        host = pill;
      }
      if (!label || label.length > 80) {
        link.remove();
        return;
      }
      host.replaceWith(clone.ownerDocument.createTextNode(' (' + label + ')'));
    });
  }

  // Section titles are role="heading" divs. Turndown does not treat a role as
  // a heading, so the outline was coming out as plain lines between rules.
  function promoteHeadings(clone) {
    clone.querySelectorAll('[role="heading"]').forEach(node => {
      const level = googleHeadingLevel(node);
      if (level < 2 || level > 4) return;
      const heading = clone.ownerDocument.createElement('h' + level);
      heading.textContent = (node.textContent || '').replace(/\s+/g, ' ').trim();
      if (!heading.textContent) return;
      node.replaceWith(heading);
    });
  }

  // The disclaimer and the "a copy of this chat will be included" notice are
  // short lines with no markup, in whatever language the page is in, and they
  // sit after the answer. A real closing paragraph of the answer runs well
  // past this, which is the same bound the DOM trim uses.
  function trimTrailingLines(markdown) {
    const lines = String(markdown || '').split('\n');
    let removed = 0;
    while (lines.length && removed < FURNITURE_MAX_BLOCKS) {
      const last = lines[lines.length - 1].trim();
      if (!last) {
        lines.pop();
        continue;
      }
      // A line with a $ in it holds a formula (or a price): the answer's.
      if (last.length > FURNITURE_MAX_CHARS || /^[#>*\-+|]/.test(last) || last.includes('](') || last.includes('$')) break;
      // A closing code fence (everything above it is code) or a numbered item.
      if (/^(?:`{3,}|~{3,}|\d+[.)]\s)/.test(last)) break;
      lines.pop();
      removed++;
    }
    return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  }

  // Formulas are images that carry their own LaTeX in data-xpm-latex: inline
  // inside .mTEjhd, on their own line inside .cPGBZb. The image goes with the
  // hidden and base64 images below, so the formula is turned into a marked
  // span first, and the Turndown rule writes it out verbatim — as text,
  // Turndown would escape every subscript underscore and every backslash.
  const GOOGLE_LATEX_MARK = '[data-unshell-latex]';

  function markGoogleLatex(root) {
    root.querySelectorAll('[data-xpm-latex]').forEach(node => {
      // Gone already, along with an earlier formula's container.
      if (!root.contains(node)) return;
      const tex = String(node.getAttribute('data-xpm-latex') || '').trim();
      if (!tex) return;
      const within = (selector) => {
        const found = node.closest(selector);
        return found && found !== root && root.contains(found) ? found : null;
      };
      // The wrapper goes with the image when this formula is all it holds;
      // otherwise the image is replaced on its own, so a wrapper with two
      // formulas keeps both. Outside either known wrapper it reads as inline.
      const alone = (wrapper) => (wrapper && wrapper.querySelectorAll('[data-xpm-latex]').length === 1 ? wrapper : null);
      const block = within('.cPGBZb');
      const holder = alone(block) || alone(within('.mTEjhd')) || node;
      const marker = root.ownerDocument.createElement('span');
      marker.setAttribute('data-unshell-latex', tex);
      marker.setAttribute('data-display', block ? 'block' : 'inline');
      // Text, so that neither Turndown nor the furniture trim takes it for an
      // empty element.
      marker.textContent = tex;
      holder.replaceWith(marker);
    });
  }

  function googleLatexRule(service) {
    service.addRule('googleLatex', {
      filter: node => node.nodeType === 1 && node.hasAttribute('data-unshell-latex'),
      replacement: (content, node) => {
        const tex = node.getAttribute('data-unshell-latex');
        return node.getAttribute('data-display') === 'block'
          ? `\n\n$$\n${tex}\n$$\n\n`
          : `$${tex}$`;
      }
    });
    return service;
  }

  function googleAnswerMarkdown(main, createTurndown) {
    const clone = main.cloneNode(true);
    markGoogleLatex(clone);
    // Feedback rails, "show more" affordances and the sources carousel are
    // chrome around the answer, not the answer.
    // The feedback panel first, while it is still recognisable. It is a block of
    // controls closing with Google's own policy links, and those URLs are the
    // one part of it that is never translated — unlike every string in it.
    clone.querySelectorAll(SHARE_AND_FEEDBACK_LINKS)
      .forEach(link => {
        const panel = link.closest('div');
        if (panel && panel !== clone) panel.remove();
      });

    // Share sheets and feedback prompts are dialogs, and ARIA roles are the one
    // part of Google's markup that is neither hashed nor translated.
    clone.querySelectorAll('[role="dialog"], [role="alertdialog"], [aria-modal="true"], [role="menu"], [role="tooltip"], [role="alert"], [role="status"]')
      .forEach(node => node.remove());

    replaceCitationChips(clone);
    promoteHeadings(clone);
    clone.querySelectorAll('hr').forEach(node => node.remove());
    // Share-sheet titles. The answer's own sections are level 2–3, promoted
    // above; a short h1 in this column is the dialog, not the answer.
    clone.querySelectorAll('h1').forEach(node => {
      if ((node.textContent || '').trim().length < FURNITURE_MAX_CHARS) node.remove();
    });

    clone.querySelectorAll('button, [role="button"], [role="navigation"], [role="listbox"], svg, style, script')
      .forEach(node => node.remove());

    // The action rail under the answer — copy, share, good response, bad
    // response, and the acknowledgement that replaces them — is built from
    // tooltips the page hides from assistive technology. Google says they are
    // not content; taking it at its word costs nothing, because the answer
    // itself is never hidden from a screen reader.
    clone.querySelectorAll('[aria-hidden="true"]').forEach(node => node.remove());
    // Google hangs a citation chip on the end of most sentences. The chip is an
    // icon, so the link has no text of its own and Turndown writes an empty
    // link — "[](https://…)" — into the middle of the prose. The citation is
    // worth nothing without its label, and the sentence reads worse with it.
    clone.querySelectorAll('a').forEach(link => {
      if (!(link.textContent || '').trim()) link.remove();
    });
    trimGoogleFurniture(clone);
    let markdown = '';
    if (createTurndown) {
      try {
        markdown = googleLatexRule(createTurndown()).turndown(clone.innerHTML).trim();
      } catch (error) {
        logger.error('Turndown failed on the AI Mode answer', error);
      }
    }
    if (!markdown) markdown = (clone.textContent || '').trim();
    return trimTrailingLines(markdown);
  }

  // The source column is a second list of the same cards: the one on screen,
  // and a hidden copy whose text nodes are sn._setImageSrc(…, 'data:image…')
  // calls. That second copy is what a full-page conversion dumps as base64.
  // The card's own link is /goto?url=<opaque>, which is not an address either;
  // the publisher site is on the favicon URL beside the card.
  function publisherSite(card) {
    const html = card.innerHTML || '';
    const found = html.match(/https?:\/\/[a-z0-9.-]+\.[a-z]{2,}[^"'\\\s<]*/gi) || [];
    for (let i = 0; i < found.length; i++) {
      let host = '';
      let origin = '';
      try {
        const url = new URL(found[i]);
        host = url.hostname;
        origin = url.origin;
      } catch (error) {
        continue;
      }
      if (/gstatic|google|ggpht|youtube|googleapis|googleusercontent/i.test(host)) continue;
      return origin;
    }
    return '';
  }

  function sourceTitle(link) {
    return (link.getAttribute('aria-label') || '')
      .replace(/\.\s+[^.0-9]{1,48}\.\s*$/, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function googleSourceEntries() {
    const column = document.querySelector('[data-container-id="rhs-col"]');
    if (!column) return [];
    const seen = new Set();
    const entries = [];
    column.querySelectorAll('li').forEach(card => {
      const link = card.querySelector('a[href*="goto?url="]');
      if (!link) return;
      const key = link.getAttribute('href') || '';
      if (!key || seen.has(key)) return;
      const title = sourceTitle(link);
      if (!title) return;
      seen.add(key);
      const lines = (card.innerText || '').split('\n').map(line => line.trim()).filter(Boolean);
      const dirty = /setImageSrc|data:image/i.test(card.textContent || '') || lines.length < 2;
      let publisher = '';
      let snippet = '';
      if (!dirty) {
        publisher = lines[0] || '';
        if (publisher === title) publisher = '';
        snippet = lines.length > 2 ? lines.slice(2).join(' ') : (lines[1] && lines[1] !== title ? lines[1] : '');
      }
      entries.push({
        title,
        publisher,
        snippet,
        site: publisherSite(card)
      });
    });
    return entries;
  }

  function escapeLinkText(text) {
    return text.replace(/[\[\]]/g, '');
  }

  function googleSourcesMarkdown() {
    const entries = googleSourceEntries();
    if (!entries.length) return '';
    const items = entries.map(entry => {
      const title = escapeLinkText(entry.title);
      const linked = entry.site ? `[${title}](${entry.site})` : title;
      const who = entry.publisher && entry.publisher !== entry.title ? ` — ${entry.publisher}` : '';
      const snippet = entry.snippet ? `\n  ${entry.snippet}` : '';
      return `- ${linked}${who}${snippet}`;
    });
    return `## Sources\n\n${items.join('\n')}`;
  }

  // The search page around an AI Mode answer is chrome: the tab strip, the
  // sign-in button, the voice-search prompts, and a hidden copy of the source
  // list that is mostly base64. The page worth copying is the answer, and on
  // a full-page copy the source column beside it.
  async function convertPage(settings, deps) {
    logger = (deps && deps.logger) || logger;
    const createTurndown = deps && deps.createTurndown;
    const site = getSite(window.location);
    if (!site || site.id !== 'google-ai' || !isThreadUrl(site, window.location)) return null;

    // On a thread it cannot read this throws with what was missing; it never
    // hands back an empty conversation.
    const captured = await extractGoogleAiMode(createTurndown);

    const query = captured.title || document.title;
    const body = [];
    captured.messages.forEach(message => {
      if (message.role === 'user') body.push(`## ${message.text}`);
      else if (message.text) body.push(message.text);
    });
    let markdown = `# ${query}\n\n${body.join('\n\n')}`;
    if (settings && settings.contentScope === 'fullPage') {
      const sources = googleSourcesMarkdown();
      if (sources) markdown += `\n\n${sources}`;
    }

    return {
      markdown,
      url: pageUrl(),
      articleData: {
        title: query,
        author: '',
        siteName: site.label,
        publishedTime: '',
        excerpt: (captured.messages.find(message => message.role === 'assistant') || captured.messages[0]).text.slice(0, 300)
      }
    };
  }

  // ==========================================================================
  // EXCHANGES
  // ==========================================================================

  // One exchange = a user turn plus everything the assistant said in reply.
  // Leading assistant turns (a greeting before the first prompt) form their own
  // group so nothing silently disappears.
  function groupExchanges(messages) {
    const groups = [];
    let current = null;
    messages.forEach(message => {
      if (message.role === 'user') {
        current = { messages: [message] };
        groups.push(current);
      } else if (current) {
        current.messages.push(message);
      } else {
        groups.push({ messages: [message] });
        current = null;
      }
    });
    return groups;
  }

  function resolveLimit(settings) {
    const raw = settings && settings.chatExchangeLimit;
    if (raw === 'all' || raw === 0) return Infinity;
    const parsed = parseInt(raw, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : Infinity;
  }

  // ==========================================================================
  // RENDERING
  // ==========================================================================

  function formatTime(value) {
    if (!value) return '';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    return date.toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  }

  const DAY_MS = 24 * 60 * 60 * 1000;

  // How much of a conversation a copy takes. 'days' (what the popup sends by
  // default) keeps the exchanges started in the last N days, by the dates the
  // site gave its messages; 'exchanges' keeps the last N; 'all' keeps every
  // one. Settings with no mode, from an older caller, mean exchanges, which is
  // what they always meant.
  function resolveRange(settings) {
    const mode = settings && settings.chatRangeMode;
    if (mode === 'all') return { mode: 'all' };
    if (mode === 'days') {
      const days = parseInt(settings.chatDays, 10);
      if (!Number.isFinite(days) || days <= 0) {
        throw new Error(`Chat range: "${settings.chatDays}" is not a number of days.`);
      }
      return { mode: 'days', days };
    }
    return { mode: 'exchanges' };
  }

  // When an exchange happened: the first dated message in it, normally the
  // question. ISO strings come from the APIs; a page's data-timestamp can be
  // epoch seconds or milliseconds.
  function exchangeTime(group) {
    const dated = group.messages.find((message) => message.time);
    if (!dated) return null;
    const raw = String(dated.time).trim();
    if (/^\d{10}$/.test(raw)) return Number(raw) * 1000;
    if (/^\d{13}$/.test(raw)) return Number(raw);
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : null;
  }

  function plural(count, word) {
    return `${count} ${word}${count === 1 ? '' : 's'}`;
  }

  function render(conversation, site, settings) {
    const groups = groupExchanges(conversation.messages);
    const range = resolveRange(settings);
    let kept = groups;
    let rangeNote = '';
    let notice = '';
    const older = !!conversation.olderMissing;

    if (range.mode === 'days') {
      const times = groups.map(exchangeTime);
      if (groups.length && times.every((time) => time !== null)) {
        const cutoff = Date.now() - range.days * DAY_MS;
        kept = groups.filter((group, index) => times[index] >= cutoff);
        if (!kept.length) {
          const latest = formatTime(new Date(Math.max(...times)).toISOString());
          throw extractionError(
            `No message in this chat is newer than ${plural(range.days, 'day')}; the latest is from ${latest}. ` +
            'Pick a longer range in Settings → Chats.'
          );
        }
        rangeNote = ` (last ${plural(range.days, 'day')})`;
      } else {
        // A chat without dates cannot be cut by date. It is cut by the
        // exchange count instead — and the copy and the popup both say so.
        const limit = resolveLimit(settings);
        kept = limit === Infinity ? groups : groups.slice(-limit);
        const applied = limit === Infinity ? 'all' : String(limit);
        rangeNote = ` (last ${applied}; this chat has no message dates, so the ${range.days}-day range could not apply)`;
        notice = limit === Infinity
          ? 'copied the whole chat: it has no message dates'
          : `copied the last ${plural(limit, 'exchange')}: this chat has no message dates`;
      }
    } else if (range.mode === 'exchanges') {
      const limit = resolveLimit(settings);
      kept = limit === Infinity ? groups : groups.slice(-limit);
      rangeNote = limit === Infinity ? '' : ` (last ${Math.min(limit, groups.length)})`;
    }

    const messages = kept.reduce((all, group) => all.concat(group.messages), []);
    if (!messages.length) return null;

    // What a chat read from the page could not get, said in the copy and in
    // the popup. Older history matters only when the range reached for it.
    const gaps = [];
    if (older && kept.length === groups.length) {
      gaps.push('older messages did not finish loading; the copy starts at the oldest one that loaded');
    }
    if (conversation.incomplete) gaps.push(conversation.incomplete);

    // A local front-end has no brand name; the origin is the honest label.
    const label = (site && site.label) || window.location.hostname || 'Chat';
    const header = [
      `# ${conversation.title || 'Conversation'}`,
      '',
      `**Source:** ${label} — ${pageUrl()}`,
      `**Exchanges:** ${kept.length} of ${older ? 'at least ' : ''}${groups.length}${rangeNote}`,
      ...gaps.map(gap => `**Note:** Incomplete copy: ${gap}.`),
      `**Messages:** ${messages.length}`,
      `**Exported:** ${formatTime(new Date().toISOString())}`
    ].join('\n');

    // Each turn is its own block with a role and a time, so a model reading the
    // transcript can tell them apart and quote them.
    const body = messages.map(message => {
      const role = message.role === 'user' ? 'User' : 'Assistant';
      const time = formatTime(message.time);
      return `### ${role}${time ? ` · ${time}` : ''}\n\n${message.text}`;
    }).join('\n\n---\n\n');

    return {
      markdown: `${header}\n\n---\n\n${body}`,
      notice: [notice].concat(gaps.map(gap => `incomplete copy: ${gap}`)).filter(Boolean).join('; '),
      url: pageUrl(),
      articleData: {
        title: conversation.title || document.title,
        author: '',
        siteName: label,
        publishedTime: '',
        excerpt: (messages[0].text || '').slice(0, 300)
      }
    };
  }

  // ==========================================================================
  // PUBLIC API
  // ==========================================================================

  // Cheap probe for the popup: is this page a conversation worth offering the
  // button for, and how many exchanges are in it.
  function inspect() {
    const site = getSite(window.location);
    const onThread = site ? isThreadUrl(site, window.location) : false;
    const turns = collectTurns(turnSelector(onThread));
    const labelled = turns.filter(turn => roleFromAttributes(turn) || roleFromHints(turn)).length;

    const exchanges = turns.length ? groupExchanges(
      turns.map((turn, index) => ({
        role: roleFromAttributes(turn) || roleFromHints(turn) || (index % 2 === 0 ? 'user' : 'assistant'),
        text: 'x'
      }))
    ).length : 0;

    // A known chat host on a thread URL is enough on its own. Anywhere else we
    // require the page to say who is speaking on most turns — otherwise a
    // comment thread or a forum would light the button up on a page that has
    // no conversation to copy.
    const knownChat = !!site && onThread && (!!site.api || !!site.extract || turns.length > 0);
    const looksLikeChat = turns.length >= 4 && labelled >= Math.ceil(turns.length / 2);

    return {
      isChat: knownChat || looksLikeChat,
      site: site ? site.id : null,
      label: (site && site.label) || window.location.hostname,
      exchanges
    };
  }

  // Returns { markdown, articleData }, or null when this page holds no
  // conversation (caller falls back to the generic extractor).
  async function convert(settings, deps) {
    logger = (deps && deps.logger) || logger;
    const createTurndown = deps && deps.createTurndown;
    const site = getSite(window.location);
    const deadline = Date.now() + WALK_BUDGET;

    if (site && site.api && isThreadUrl(site, window.location)) {
      try {
        const conversation = await site.api(window.location);
        if (conversation && conversation.messages.length) {
          return render(conversation, site, settings || {});
        }
      } catch (error) {
        // The API is the better source, not the only one: fall through to the
        // DOM rather than failing the copy outright.
        logger.error(`${site.label} API unavailable, using the rendered page`, error);
      }
    }

    // A site with its own extractor knows something the generic reader cannot
    // work out from the markup alone. It returns the conversation or throws
    // with what it could not find: handing its page to the generic reader
    // would copy whatever that page happened to hold, under this site's name.
    if (site && site.extract && isThreadUrl(site, window.location)) {
      const captured = await site.extract(createTurndown);
      // The thread is the whole page. A saved "last 10" would drop the start
      // of an AI Mode conversation the user asked to copy in full.
      const chatSettings = site.id === 'google-ai'
        ? Object.assign({}, settings || {}, { chatRangeMode: 'all', chatExchangeLimit: 'all' })
        : (settings || {});
      return render(captured, site, chatSettings);
    }

    const scraped = await extractFromDom(site, createTurndown, settings || {}, deadline);
    if (!scraped) return null;
    return render(scraped, site, settings || {});
  }

  return {
    WALK_BUDGET,
    getSite,
    inspect,
    convert,
    convertPage,
    // Exposed for tests
    _internals: {
      extractGoogleAiMode,
      googleTurnHeadings,
      isGoogleAiModeRoute, stripGoogleLabels, mergeTurns,
      groupExchanges, resolveLimit, walkActiveBranch, roleFromHints, collectTurns, render, SITES }
  };
})();

if (typeof window !== 'undefined') {
  window.UnshellChat = UnshellChat;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = UnshellChat;
}

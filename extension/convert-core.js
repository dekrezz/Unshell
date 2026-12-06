// Unshell Conversion Core
// The document-to-Markdown path the content script runs on the rendered page.
// Nothing here reads `window.location` or `document.title`: the caller passes
// the source URL and title explicitly.

var UnshellConvert = typeof UnshellConvert !== 'undefined' ? UnshellConvert : (function() {
  'use strict';

  const MIN_CONTENT_LENGTH = 50;      // Minimum meaningful iframe content length
  const LARGE_CONTENT_BYTES = 1000000;
  const TRUNCATE_BYTES = 100000;

  const NULL_LOGGER = {
    log: function() {},
    error: function() {}
  };

  // ==========================================================================
  // Token estimation (shared with the content script's message handler)
  // ==========================================================================

  function estimateTokens(markdown) {
    try {
      const wordCount = String(markdown).split(/\s+/).filter(w => w.length > 0).length;
      const charCount = String(markdown).length;
      return Math.ceil(Math.max(wordCount * 0.75, charCount / 4));
    } catch (e) {
      return 0;
    }
  }

  // ==========================================================================
  // CONTENT EXTRACTION
  // ==========================================================================

  function extractFullPageContent(doc, url) {
    removeRedditAds(doc.body || doc, url);
    const scripts = doc.getElementsByTagName('script');
    const styles = doc.getElementsByTagName('style');
    for (let i = scripts.length - 1; i >= 0; i--) {
      scripts[i].parentNode.removeChild(scripts[i]);
    }
    for (let i = styles.length - 1; i >= 0; i--) {
      styles[i].parentNode.removeChild(styles[i]);
    }
    return doc.body;
  }

  function extractMainContent(doc, ctx) {
    try {
      const documentClone = doc.implementation.createHTMLDocument('Article');
      documentClone.documentElement.innerHTML = doc.documentElement.innerHTML;
      // Before Readability, not after: it strips class attributes from what it
      // returns, so by the time cleanContent runs there is nothing left to
      // identify an icon font by, and the ligature survives into the Markdown.
      removeIconLigatures(documentClone.body);
      // Same reason, plus a stronger one: a promoted post is structurally a
      // post, so left in place it competes for Readability's score and can be
      // picked as the article outright.
      removeRedditAds(documentClone.body, ctx.url);
      const reader = new Readability(documentClone);
      const article = reader.parse();

      if (!article || !article.content) {
        throw new Error('Could not extract main content');
      }

      const container = doc.createElement('div');
      container.innerHTML = article.content;

      return {
        content: container,
        articleData: {
          title: article.title || ctx.title,
          author: article.byline || extractAuthorFromMeta(ctx.doc),
          siteName: article.siteName || extractSiteNameFromMeta(ctx.doc, ctx.url),
          publishedTime: article.publishedTime || extractPublishedDateFromMeta(ctx.doc),
          excerpt: article.excerpt || ''
        },
        textLength: ((article.textContent || '').trim()).length
      };
    } catch (error) {
      console.error('Readability error:', error);
      ctx.logger.error('Readability error', error);
      return {
        content: fallbackContentExtraction(doc),
        articleData: null,
        textLength: 0
      };
    }
  }

  function fallbackContentExtraction(doc) {
    const container = doc.createElement('div');
    const mainContent = doc.querySelector('main') ||
                        doc.querySelector('article') ||
                        doc.querySelector('.content') ||
                        doc.querySelector('#content') ||
                        doc.body;
    container.appendChild(mainContent.cloneNode(true));
    return container;
  }

  function extractAuthorFromMeta(doc) {
    const authorSelectors = [
      'meta[name="author"]',
      'meta[property="article:author"]',
      'meta[name="dcterms.creator"]',
      'meta[name="DC.creator"]',
      'meta[property="og:author"]'
    ];
    for (const selector of authorSelectors) {
      const metaTag = doc.querySelector(selector);
      if (metaTag && metaTag.content) {
        return metaTag.content.trim();
      }
    }
    return '';
  }

  function extractSiteNameFromMeta(doc, url) {
    const siteNameSelectors = [
      'meta[property="og:site_name"]',
      'meta[name="application-name"]',
      'meta[name="apple-mobile-web-app-title"]'
    ];
    for (const selector of siteNameSelectors) {
      const metaTag = doc.querySelector(selector);
      if (metaTag && metaTag.content) {
        return metaTag.content.trim();
      }
    }
    try {
      return new URL(url).hostname;
    } catch (e) {
      return '';
    }
  }

  function extractPublishedDateFromMeta(doc) {
    const dateSelectors = [
      'meta[property="article:published_time"]',
      'meta[name="dcterms.created"]',
      'meta[name="DC.date.created"]',
      'meta[name="date"]',
      'meta[property="og:published_time"]',
      'time[datetime]',
      'time[pubdate]'
    ];
    for (const selector of dateSelectors) {
      const element = doc.querySelector(selector);
      if (element) {
        const dateValue = element.getAttribute('content') ||
                         element.getAttribute('datetime') ||
                         element.textContent;
        if (dateValue) {
          try {
            const date = new Date(dateValue.trim());
            if (!isNaN(date.getTime())) {
              return date.toISOString().split('T')[0];
            }
          } catch (e) {
            return dateValue.trim();
          }
        }
      }
    }
    return '';
  }

  // ==========================================================================
  // IFRAME CONTENT EXTRACTION
  // ==========================================================================
  //
  // Same-origin frames (including srcdoc) are read through the DOM.
  // Cross-origin frames stay behind the browser's origin checks: we keep a
  // link/warning instead of asking another window to echo its HTML.
  //
  // In a *fetched* document no frame has a contentWindow at all — nothing was
  // ever loaded — so the warning says that instead of blaming the origin check.

  function isHttpOrHttpsUrl(src) {
    if (!src || typeof src !== 'string') {
      return false;
    }
    // Require an explicit http(s) URL so srcdoc HTML cannot be resolved as
    // a relative path against the page.
    if (!/^https?:\/\//i.test(src.trim())) {
      return false;
    }
    try {
      const url = new URL(src);
      return url.protocol === 'http:' || url.protocol === 'https:';
    } catch (e) {
      return false;
    }
  }

  function iframeFallbackInfo(iframe, iframeSrc) {
    return {
      src: iframeSrc,
      title: iframe.title || iframe.getAttribute('aria-label') || 'Embedded content'
    };
  }

  function createIframePlaceholder(doc, iframeSrc, iframeTitle) {
    const linkDiv = doc.createElement('div');
    linkDiv.className = 'unshell-iframe-link';
    const p = doc.createElement('p');
    p.appendChild(doc.createTextNode('[Embedded content: '));
    const title = iframeTitle || 'Embedded content';
    if (isHttpOrHttpsUrl(iframeSrc)) {
      const a = doc.createElement('a');
      a.href = iframeSrc;
      a.textContent = title;
      p.appendChild(a);
    } else {
      p.appendChild(doc.createTextNode(title));
    }
    p.appendChild(doc.createTextNode(']'));
    linkDiv.appendChild(p);
    return linkDiv;
  }

  function isSameOriginIframe(iframe) {
    try {
      if (!iframe.contentWindow) {
        return false;
      }
      const iframeDoc = iframe.contentWindow.document;
      return !!iframeDoc;
    } catch (e) {
      return false;
    }
  }

  // Ad slots, ad-tech hosts, consent frames and sync pixels. Their content is
  // never the page's, so they are neither read nor counted as unreadable.
  const AD_FRAME_LABEL = /google_ads|aswift_|3rd party ad|advertisement|taboola|outbrain|sp_message|consent/i;
  const AD_FRAME_HOST = /(^|\.)(doubleclick\.net|googlesyndication\.com|amazon-adsystem\.com|adnxs\.com|criteo\.(com|net)|taboola\.com|outbrain\.com|teads\.tv|imasdk\.googleapis\.com)$/i;

  function isJunkIframe(iframe, live) {
    const label = [iframe.id, iframe.name, iframe.title, iframe.getAttribute('aria-label')].join(' ');
    if (AD_FRAME_LABEL.test(label)) return true;
    if (isHttpOrHttpsUrl(iframe.src) && AD_FRAME_HOST.test(new URL(iframe.src).hostname)) return true;
    if (/^[01]$/.test(iframe.getAttribute('width')) || /^[01]$/.test(iframe.getAttribute('height'))) return true;
    if (!live) return false;
    // A drawn frame under 4px is a pixel; a hidden one (an inactive tab) is
    // junk only when it loads nothing.
    return iframe.checkVisibility()
      ? iframe.offsetWidth < 4 || iframe.offsetHeight < 4
      : !iframe.src && !iframe.srcdoc;
  }

  function isRemoteIframeSrc(iframe) {
    return !!(iframe.src && iframe.src !== 'about:blank' && iframe.src !== 'javascript:void(0)');
  }

  function tryExtractSameOriginIframe(doc, iframe, iframeSrc, index) {
    const iframeDoc = iframe.contentWindow.document;
    const iframeBody = iframeDoc.body;
    const clonedIframeContent = iframeBody.cloneNode(true);

    const scripts = clonedIframeContent.querySelectorAll('script, style, noscript');
    for (let j = scripts.length - 1; j >= 0; j--) {
      scripts[j].parentNode.removeChild(scripts[j]);
    }

    const iframeText = clonedIframeContent.textContent || '';
    if (iframeText.trim().length <= MIN_CONTENT_LENGTH) {
      return { skipped: true, contentLength: iframeText.length };
    }

    const wrapper = doc.createElement('div');
    wrapper.className = 'unshell-iframe-content';
    wrapper.setAttribute('data-iframe-src', iframeSrc);
    wrapper.setAttribute('data-iframe-index', String(index));
    while (clonedIframeContent.firstChild) {
      wrapper.appendChild(clonedIframeContent.firstChild);
    }
    return { wrapper, contentLength: iframeText.length };
  }

  function collectIframeExtraction(ctx, iframes, logLabel) {
    const extractedContents = [];
    const unreadableIframes = [];

    ctx.logger.log(logLabel, {
      originalIframes: iframes.length
    });

    for (let i = 0; i < iframes.length; i++) {
      const iframe = iframes[i];
      const iframeSrc = iframe.src || iframe.srcdoc || 'about:blank';

      if (isJunkIframe(iframe, ctx.live)) {
        continue;
      }

      if (ctx.live && isSameOriginIframe(iframe)) {
        try {
          const result = tryExtractSameOriginIframe(ctx.doc, iframe, iframeSrc, i);
          if (result.wrapper) {
            extractedContents.push(result.wrapper);
            ctx.logger.log('Extracted same-origin iframe', {
              src: iframeSrc.substring(0, 50),
              contentLength: result.contentLength
            });
          } else {
            ctx.logger.log('Iframe skipped (not enough content)', {
              src: iframeSrc.substring(0, 50),
              contentLength: result.contentLength
            });
          }
        } catch (e) {
          ctx.logger.error('Same-origin iframe extraction failed', e);
          if (iframe.src) {
            unreadableIframes.push(iframeFallbackInfo(iframe, iframeSrc));
          }
        }
      } else if (isRemoteIframeSrc(iframe)) {
        unreadableIframes.push(iframeFallbackInfo(iframe, iframeSrc));
      }
    }

    ctx.logger.log('Iframe extraction complete', {
      extracted: extractedContents.length,
      unreadable: unreadableIframes.length
    });

    return { extractedContents, unreadableIframes };
  }

  function unreadableIframeWarnings(ctx, unreadableIframes) {
    if (unreadableIframes.length === 0) {
      return [];
    }
    return [{
      type: ctx.live ? 'crossOriginIframe' : 'unloadedIframe',
      count: unreadableIframes.length,
      details: unreadableIframes.slice(0, 3)
    }];
  }

  // Extract iframe content from the ORIGINAL document and append it to the
  // content, because Readability may have removed the iframes.
  function extractAndReplaceIframesFromOriginal(ctx, clonedContent) {
    const originalIframes = Array.from(ctx.doc.querySelectorAll('iframe'));
    const { extractedContents, unreadableIframes } = collectIframeExtraction(
      ctx,
      originalIframes,
      'Starting iframe extraction from original document'
    );

    if (extractedContents.length > 0) {
      ctx.logger.log('Appending extracted iframe content to cloned content', {
        count: extractedContents.length
      });

      const iframeSection = ctx.doc.createElement('div');
      iframeSection.className = 'unshell-iframes';

      extractedContents.forEach((wrapper, index) => {
        const section = ctx.doc.createElement('div');
        section.className = 'unshell-iframe-section';
        section.appendChild(ctx.doc.createElement('hr'));
        const heading = ctx.doc.createElement('h3');
        heading.textContent = `Embedded Content ${index + 1}`;
        section.appendChild(heading);
        section.appendChild(wrapper);
        iframeSection.appendChild(section);
      });

      clonedContent.appendChild(iframeSection);
      ctx.logger.log('Appended iframe content to cloned content');
    }

    return unreadableIframeWarnings(ctx, unreadableIframes);
  }

  // fullPage / selection scope: the iframes are still present in the cloned
  // content, so they are replaced in place. convertDocument stamps each clone
  // iframe with its index in the source document before anything is removed;
  // only the selection, cut from the live page, has no stamp.
  function extractAndReplaceIframesFromCloned(ctx, content, preserveIframeLinks) {
    const originalIframes = Array.from(ctx.doc.querySelectorAll('iframe'));
    const { extractedContents, unreadableIframes } = collectIframeExtraction(
      ctx,
      originalIframes,
      'Starting iframe extraction from cloned content'
    );

    const clonedIframes = Array.from(content.querySelectorAll('iframe'));
    for (let i = 0; i < clonedIframes.length; i++) {
      const iframe = clonedIframes[i];
      const iframeSrc = iframe.src || iframe.srcdoc || 'about:blank';

      const index = iframe.hasAttribute('data-unshell-frame')
        ? Number(iframe.getAttribute('data-unshell-frame'))
        : i;
      const extractedContent = extractedContents.find(c =>
        parseInt(c.getAttribute('data-iframe-index'), 10) === index
      );

      if (extractedContent) {
        const replacementDiv = ctx.doc.createElement('div');
        replacementDiv.className = 'unshell-iframe-replacement';
        while (extractedContent.firstChild) {
          replacementDiv.appendChild(extractedContent.firstChild);
        }
        iframe.parentNode.replaceChild(replacementDiv, iframe);
      } else if (preserveIframeLinks && iframeSrc && iframeSrc !== 'about:blank' &&
                 !isJunkIframe(originalIframes[index], ctx.live)) {
        const iframeTitle = iframe.title || iframe.getAttribute('aria-label') || 'Embedded content';
        iframe.parentNode.replaceChild(
          createIframePlaceholder(ctx.doc, iframeSrc, iframeTitle), iframe);
      } else {
        iframe.parentNode.removeChild(iframe);
      }
    }

    return unreadableIframeWarnings(ctx, unreadableIframes);
  }

  // ==========================================================================
  // CONTENT CLEANING
  // ==========================================================================

  // Icon fonts draw a glyph from a ligature, so the element's TEXT is the icon's
  // NAME. On screen the reader sees an arrow; in Markdown they get the bare word
  // "arrow_forward" wedged into a sentence, and a page of icon buttons turns
  // into a list of nouns nobody wrote.
  //
  // Two rules keep this from eating real content. Only LEAF elements are
  // considered, so a card that wraps an icon next to its caption keeps the
  // caption — which matters on the pages where icon names are the subject, like
  // an icon gallery. And only a single wordless token is taken: "arrow_forward"
  // and "expand_more" go, a sentence never does.
  const ICON_FONT_SELECTOR = [
    '.material-icons', '.material-icons-outlined', '.material-icons-round',
    '[class*="material-symbols"]',
    '.fa', '.fas', '.far', '.fab', '.fal', '.fad',
    '[class^="fa-"]', '[class*=" fa-"]',
    '.glyphicon', '[class^="glyphicon-"]',
    '[class^="bi-"]', '[class*=" bi-"]',
    'ion-icon',
    '[class^="ri-"]', '[class*=" ri-"]',
    '[class*="lucide"]', '[class*="feather-icon"]'
  ].join(', ');

  const LIGATURE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;

  // The element's own text, ignoring anything a child contributes.
  function ownText(node) {
    let text = '';
    for (let i = 0; i < node.childNodes.length; i++) {
      const child = node.childNodes[i];
      if (child.nodeType === 3) text += child.nodeValue;
    }
    return text.trim();
  }

  function removeIconLigatures(content) {
    const candidates = content.querySelectorAll(ICON_FONT_SELECTOR);
    for (let i = 0; i < candidates.length; i++) {
      const node = candidates[i];
      if (!node.parentNode) continue;

      if (node.children.length === 0) {
        const text = (node.textContent || '').trim();
        if (text && text.length <= 40 && LIGATURE.test(text)) {
          node.parentNode.removeChild(node);
        }
        continue;
      }

      // Not a leaf, but still an icon: ad scripts and page annotators inject
      // their own markup inside the icon's span, which would otherwise shield
      // the ligature from removal. Take the element's own text and leave
      // whatever was injected to the rules that handle it.
      const own = ownText(node);
      if (!own || own.length > 40 || !LIGATURE.test(own)) continue;
      for (let j = node.childNodes.length - 1; j >= 0; j--) {
        const child = node.childNodes[j];
        if (child.nodeType === 3) node.removeChild(child);
      }
    }

    // The same shape, declared a second way: an element the page hides from
    // assistive technology is decoration by the author's own statement.
    const hidden = content.querySelectorAll('[aria-hidden="true"]');
    for (let i = 0; i < hidden.length; i++) {
      const node = hidden[i];
      if (!node.parentNode || node.children.length > 0) continue;
      const text = (node.textContent || '').trim();
      if (text && text.length <= 40 && LIGATURE.test(text)) {
        node.parentNode.removeChild(node);
      }
    }
  }

  // Reddit ships its own promoted posts and comment-tree ads as first-class
  // elements in the same DOM as real content, so nothing upstream has a reason
  // to drop them: to Readability a promoted post is a post, and the full-page
  // path takes the body verbatim. They are removed by name instead.
  const REDDIT_AD_SELECTORS = [
    'shreddit-ad-post',
    'shreddit-comments-page-ad',
    'shreddit-comment-tree-ad',
    'shreddit-dynamic-ad-link',
    'shreddit-sponsored-post',
    '[promoted]',
    '[is-sponsored]',
    '[data-promoted="true"]',
    '[data-testid="promotedlink"]',
    '[data-adclicklocation]',
    '.promotedlink',
    '.thing.promoted',
    '.ad-container',
    '#ad_1'
  ];

  function isRedditHost(url) {
    try {
      return /(^|\.)reddit\.com$/i.test(new URL(url).hostname);
    } catch (error) {
      return false;
    }
  }

  // Confined to Reddit hosts: a legitimate `.promoted` or `[promoted]` on some
  // other site is that site's content, and removing it would be the kind of
  // silent loss this extension exists to avoid.
  function removeRedditAds(content, url) {
    if (!isRedditHost(url)) return;

    for (const selector of REDDIT_AD_SELECTORS) {
      let elements;
      try {
        elements = content.querySelectorAll(selector);
      } catch (error) {
        continue; // a selector this DOM implementation will not parse
      }
      for (let i = elements.length - 1; i >= 0; i--) {
        if (elements[i].parentNode) elements[i].parentNode.removeChild(elements[i]);
      }
    }

    // Reddit adds ad elements faster than any fixed list tracks, but they are
    // consistently named: a shreddit-* custom element with "ad" as a word in
    // its tag. Matched on the tag name because CSS has no wildcard for it.
    const all = content.querySelectorAll('*');
    for (let i = all.length - 1; i >= 0; i--) {
      const tag = (all[i].tagName || '').toLowerCase();
      if (/^shreddit-(.+-)?ads?(-.+)?$/.test(tag) && all[i].parentNode) {
        all[i].parentNode.removeChild(all[i]);
      }
    }
  }

  // ==========================================================================
  // PAGE CLUTTER
  // ==========================================================================
  //
  // Runs on the clone before Readability (which strips the class names these
  // rules read) and before the full page is converted. Anything holding the
  // article itself (CONTENT_SELECTOR, a table or code) is never removed.

  const CONTENT_SELECTOR = 'main, article, [role="main"], [itemprop="articleBody"], h1';

  // Named by vendor or by the site's own markup for the purpose.
  const JUNK_SELECTOR = [
    '.mw-editsection',
    'ins.adsbygoogle', '[id^="google_ads_iframe"]', '[id^="div-gpt-ad"]',
    '[data-google-query-id]', '[data-ad-slot]',
    '[id^="taboola"]', '[class*="taboola"]', '.trc_related_container', '.OUTBRAIN',
    '[data-widget-id^="AR_"]',
    '#onetrust-consent-sdk', '#CybotCookiebotDialog', '#didomi-host', '#usercentrics-root',
    '[id^="sp_message_container"]', '.qc-cmp2-container', '.fc-consent-root',
    '#cmpbox', '#cmpwrapper', '.cc-window', '#iubenda-cs-banner',
    '#disqus_thread', '[data-spotim-module]', '#coral_thread', '#comments', '.comments-area'
  ].join(', ');

  // Class-name words, matched one token at a time (ad-slot, ad_slot, adSlot;
  // never "header" or "download"). camelCase is not split: a CSS-in-JS hash
  // such as kULjAD would yield "ad". AD_TOKEN applies in both scopes;
  // CHROME_TOKEN and the landmarks only on a full page and only outside the
  // article, because inside it a "related" list on an index page is the page.
  const AD_TOKEN = /^(ads?|adslot|adunit|advert|advertisement|advertising|sponsored|promoted|newsletter|subscribe|signup|paywall|consent|gdpr|share|sharing|sharebar)$/;
  const CHROME_TOKEN = /^(breadcrumbs?|toolbar|nav|navbar|masthead|footer)$/;
  // These words also name content (a "popular" plan, a restaurant's menu), so
  // a block they name goes only when it is mostly links.
  const LINK_LIST_TOKEN = /^(related|recommended|recommendations|trending|popular|tags|menu)$/;
  const LANDMARK_SELECTOR = 'nav, header, footer, aside, dialog, [role="navigation"], [role="search"], ' +
    '[role="banner"], [role="contentinfo"], [role="complementary"], [role="dialog"], ' +
    '[role="alertdialog"], [role="tooltip"], [aria-modal="true"]';
  // Inside one of these a header, footer or aside belongs to that section
  // (HTML-AAM), so it is not page chrome and a header there is not the logo.
  const SECTIONING = 'article, aside, main, nav, section';

  function charCount(el) {
    return el.textContent.replace(/\s+/g, '').length;
  }

  function linkCharCount(el) {
    let count = 0;
    el.querySelectorAll('a[href]').forEach(a => { count += charCount(a); });
    return count;
  }

  function holdsContent(el) {
    return el.matches(CONTENT_SELECTOR) || !!el.querySelector(CONTENT_SELECTOR + ', pre, table');
  }

  // Short, or mostly links, or a form: a widget, not prose.
  function isFurniture(el) {
    if (holdsContent(el)) return false;
    const text = charCount(el);
    const links = linkCharCount(el);
    return text - links <= 400 &&
      (text < 120 || links >= text / 2 || !!el.querySelector('form, input, button, select'));
  }

  // Live page only: a subtree the page does not draw (display:none, a closed
  // dialog, the mobile copy of a menu) goes when it is empty or mostly links.
  // Hidden prose stays whole: collapsed accordions, inactive tabs, closed
  // details. Frames are left to isJunkIframe.
  function removeUndrawn(live, clone) {
    const cloneChildren = Array.from(clone.children);
    for (let i = 0; i < live.children.length; i++) {
      const el = live.children[i];
      if (el.matches('pre, table, iframe')) continue;
      if (!el.checkVisibility() && !el.closest('details') &&
          getComputedStyle(el).display !== 'contents') {
        const text = charCount(el);
        if (!el.querySelector('pre, table, iframe') && (text === 0 || linkCharCount(el) >= text / 2)) {
          cloneChildren[i].remove();
        }
        continue;
      }
      removeUndrawn(el, cloneChildren[i]);
    }
  }

  function removePageClutter(body, fullPage) {
    // Permalink anchors in headings: a pilcrow or a self-link makes the
    // heading's wrapper look like a link block, and Readability drops it.
    body.querySelectorAll(':is(h1, h2, h3, h4, h5, h6) a:not([href]), :is(h1, h2, h3, h4, h5, h6) a[href^="#"]')
      .forEach(a => {
        if (/^[\s#¶§]*$/.test(a.textContent)) a.remove();
        else a.replaceWith(...a.childNodes);
      });

    body.querySelectorAll(JUNK_SELECTOR).forEach(el => {
      if (el.isConnected && !holdsContent(el)) el.remove();
    });

    body.querySelectorAll('[class], ' + LANDMARK_SELECTOR).forEach(el => {
      if (!el.isConnected) return;
      const tokens = (el.getAttribute('class') || '')
        .split(/[\s_-]+/)
        .map(token => token.toLowerCase());
      // An aside with no link or control is a note, not a sidebar.
      const landmark = el.matches(LANDMARK_SELECTOR) &&
        !(el.matches('header, footer, aside') && el.parentElement.closest(SECTIONING)) &&
        !(el.matches('aside') && !el.querySelector('a[href], form, input, button, select'));
      const candidate = tokens.some(token => AD_TOKEN.test(token)) ||
        (fullPage && !el.parentElement.closest('main, article, [role="main"]') &&
          (landmark || tokens.some(token => CHROME_TOKEN.test(token)) ||
            (tokens.some(token => LINK_LIST_TOKEN.test(token)) && linkCharCount(el) >= charCount(el) / 2)));
      if (candidate && isFurniture(el)) el.remove();
    });
  }

  // A data: URI is the image itself, inlined — favicons and thumbnails on a
  // results page routinely run to several kilobytes of base64 each. Converted
  // literally they bury the text they illustrate under walls of gibberish that
  // costs real tokens and says nothing. The alt text, where there is one, is
  // the part worth keeping.
  function removeDataUriImages(content) {
    const images = content.querySelectorAll('img[src^="data:"]');
    for (let i = images.length - 1; i >= 0; i--) {
      const image = images[i];
      const alt = (image.getAttribute('alt') || '').trim();
      if (!image.parentNode) continue;
      if (alt) {
        image.parentNode.replaceChild(content.ownerDocument.createTextNode(alt), image);
      } else {
        image.parentNode.removeChild(image);
      }
    }
  }

  function cleanContent(ctx, content, settings) {
    // For fullPage and selection scopes, extract iframes from cloned content.
    // For mainContent scope, this was already done before Readability.
    let iframeWarnings = [];
    if (settings.contentScope !== 'mainContent') {
      iframeWarnings = extractAndReplaceIframesFromCloned(
        ctx, content, settings.preserveIframeLinks !== false);
    }

    // Remove elements that shouldn't be included
    const elementsToRemove = [
      'script', 'style', 'noscript',
      'nav', 'footer', '.comments', '.ads', '.sidebar',
    ];

    if (!settings.includeImages) {
      elementsToRemove.push('img', 'picture', 'svg');
    }

    elementsToRemove.forEach(selector => {
      const elements = content.querySelectorAll(selector);
      for (let i = 0; i < elements.length; i++) {
        if (elements[i].parentNode) {
          elements[i].parentNode.removeChild(elements[i]);
        }
      }
    });

    removeRedditAds(content, ctx.url);
    removeDataUriImages(content);
    removeIconLigatures(content);

    // A button's text is a control label ("Copy link", "Show more"), unless
    // it is the question of a disclosure or sits in a heading.
    content.querySelectorAll('button').forEach(button => {
      if (!button.matches('[class*="accordion"], [class*="collaps"]') &&
          !button.closest('h1, h2, h3, h4, h5, h6, summary, dt, th, [aria-expanded], [aria-controls]')) {
        button.remove();
      }
    });

    content.querySelectorAll('p, div, section, aside').forEach(el => {
      if (content.contains(el) && !el.querySelector('img, a, table, pre, h1, h2, h3, h4, h5, h6') &&
          AD_LABEL.test(el.textContent.replace(/\s+/g, ' ').trim())) {
        el.remove();
      }
    });

    // <b><strong>x</strong></b> would come out as ****x****.
    content.querySelectorAll('b b, b strong, strong b, strong strong, i i, i em, em i, em em')
      .forEach(el => el.replaceWith(...el.childNodes));

    // <code><pre> (GeeksforGeeks) would turn the block into inline code.
    content.querySelectorAll('code').forEach(code => {
      const pres = code.querySelectorAll('pre');
      if (pres.length === 0) return;
      const language = (code.getAttribute('class') || '').match(/(?:language|lang)-\S+/);
      if (language) pres.forEach(pre => pre.classList.add(language[0]));
      code.replaceWith(...code.childNodes);
    });

    cleanLinksAndImages(content, ctx.baseURI);

    // Deepest first, so a list emptied of its items goes with them. Inside
    // code an empty line element is a blank line of the code.
    const blocks = content.querySelectorAll(
      'p, div, section, li, ul, ol, h1, h2, h3, h4, h5, h6, blockquote, figure, figcaption, tr');
    for (let i = blocks.length - 1; i >= 0; i--) {
      const block = blocks[i];
      if (!block.closest('pre') && !block.textContent.replace(/[\s\u200B\u2060\uFEFF\u00AD]/g, '') &&
          !block.querySelector('img, picture, video, audio, iframe, table, pre, hr, math')) {
        block.remove();
      }
    }

    return iframeWarnings;
  }

  // The whole text of a block that only labels an ad slot or a gallery step.
  const AD_LABEL = /^(advertisement|advertising|sponsored( content)?|ads?|anzeige|werbung|publicité|publicidad|pubblicità|реклама)( [-–—:] (continue reading below|scroll to continue( with content)?|(story|article) continues below))?$|^image \d+ of \d+$/i;

  const TRACKING_PARAM = /^(utm_\w+|itm_\w+|fbclid|gclid|gclsrc|dclid|gbraid|wbraid|msclkid|yclid|twclid|ttclid|igshid|mc_cid|mc_eid|_hsenc|_hsmi|mkt_tok|oly_anon_id|oly_enc_id|vero_id|ref_src|ref_url|cmpid|ncid|smid)$/i;

  const SHARE_URL = /^(https?:)?\/\/(www\.)?(facebook\.com\/sharer|(twitter|x)\.com\/(intent|share)|pinterest\.[a-z.]+\/pin\/create|linkedin\.com\/(shareArticle|sharing)|reddit\.com\/submit|(api\.)?whatsapp\.com\/send\/?\?text=|wa\.me\/\?text=|t\.me\/share|flipboard\.com\/bookmarklet|bsky\.app\/intent|threads\.net\/intent)|^mailto:\?/i;

  // Absolute, and without tracking parameters. The query is filtered as text:
  // URLSearchParams would re-encode the parameters that stay, and signed image
  // URLs stop working.
  function cleanUrl(url, baseURI) {
    let absolute;
    try {
      absolute = new URL(url, baseURI).href;
    } catch (e) {
      return url;
    }
    const match = absolute.match(/^([^?#]*)\?([^#]*)(#.*)?$/);
    if (!match) return absolute;
    const kept = match[2].split('&').filter(pair => pair && !TRACKING_PARAM.test(pair.split('=')[0]));
    return match[1] + (kept.length ? '?' + kept.join('&') : '') + (match[3] || '');
  }

  function cleanLinksAndImages(content, baseURI) {
    content.querySelectorAll('img').forEach(img => {
      if (/^[01]$/.test(img.getAttribute('width')) || /^[01]$/.test(img.getAttribute('height'))) {
        img.remove(); // tracking pixel
        return;
      }
      img.removeAttribute('title');
      if (img.getAttribute('src')) img.setAttribute('src', cleanUrl(img.getAttribute('src'), baseURI));
    });

    content.querySelectorAll('a').forEach(a => a.removeAttribute('title'));
    content.querySelectorAll('a[href]').forEach(a => {
      const href = a.getAttribute('href').trim();
      if (SHARE_URL.test(href) && linkCharCount(a.parentElement) >= charCount(a.parentElement)) {
        a.remove(); // a share bar; in a sentence the link is kept
      } else if (!a.textContent.trim()) {
        if (a.querySelector('img, picture, video')) a.replaceWith(...a.childNodes);
        else a.remove();
      } else if (!href || href === '#' || /^javascript:/i.test(href)) {
        a.replaceWith(...a.childNodes); // a script-driven link goes nowhere; its text stays
      } else {
        a.setAttribute('href', cleanUrl(href, baseURI));
      }
    });
  }

  // ==========================================================================
  // TURNDOWN CONFIGURATION
  // ==========================================================================

  const BLOCK_SELECTOR = 'address, article, aside, blockquote, details, div, dl, figure, footer, form, ' +
    'h1, h2, h3, h4, h5, h6, header, hr, li, main, nav, ol, p, pre, section, table, ul';

  function configureTurndownService(settings) {
    const turndownService = new TurndownService({
      headingStyle: 'atx',
      hr: '---',
      bulletListMarker: '-',
      codeBlockStyle: 'fenced',
      emDelimiter: '*'
    });

    if (settings.preserveTables) {
      // Prevent thead and tbody from adding extra newlines
      turndownService.addRule('thead', {
        filter: 'thead',
        replacement: function(content) {
          return content;
        }
      });

      turndownService.addRule('tbody', {
        filter: 'tbody',
        replacement: function(content) {
          return content;
        }
      });

      // A table that holds code or another table, sits inside one, or has a
      // single row is layout (Hacker News, code samples): its cells are
      // written as blocks. A data table gets one delimiter row after its first
      // row, as wide as its widest row.
      // Worked out once per table: per row or cell it would scan the table
      // once for each of its cells.
      const rowWidth = row => Array.from(row.cells).reduce((width, cell) => width + (cell.colSpan || 1), 0);
      const shapes = new WeakMap();
      const tableShape = node => {
        // Selecting inside one table clones its rows without the table
        // element; the selection root stands in for it.
        let table = node.closest('table');
        if (!table) for (table = node; table.parentElement; table = table.parentElement);
        if (!shapes.has(table)) {
          const rows = Array.from(table.querySelectorAll('tr'));
          shapes.set(table, {
            layout: rows.length < 2 || !!table.querySelector('pre, table') || !!table.parentElement?.closest('table'),
            firstRow: rows[0],
            width: rows.reduce((max, row) => Math.max(max, rowWidth(row)), 0)
          });
        }
        return shapes.get(table);
      };

      // Add custom table rules before default rules can process them
      turndownService.addRule('table', {
        filter: 'table',
        replacement: function(content) {
          return '\n\n' + content + '\n\n';
        }
      });

      turndownService.addRule('tableRow', {
        filter: 'tr',
        replacement: function(content, node) {
          const table = tableShape(node);
          if (table.layout) return '\n\n' + content + '\n\n';
          if (node !== table.firstRow) return '|' + content + '\n';
          return '|' + content + '  |'.repeat(table.width - rowWidth(node)) + '\n' +
            '|' + ' --- |'.repeat(table.width) + '\n';
        }
      });

      turndownService.addRule('tableCell', {
        filter: ['th', 'td'],
        replacement: function(content, node) {
          if (tableShape(node).layout) return '\n\n' + content + '\n\n';
          const cell = content.trim().replace(/\|/g, '\\|').replace(/\s*\n\s*/g, '<br>');
          return ' ' + cell + ' |' + '  |'.repeat((node.colSpan || 1) - 1);
        }
      });
    }

    if (!settings.includeImages) {
      turndownService.addRule('images', {
        filter: 'img',
        replacement: function() {
          return '';
        }
      });
    }

    // An empty link is dropped. A link around blocks (a teaser card) links
    // the first line of text instead of wrapping headings in [ ].
    turndownService.addRule('link', {
      filter: function(node) {
        return node.nodeName === 'A' && !!node.getAttribute('href');
      },
      replacement: function(content, node) {
        if (!content.trim()) return '';
        if (!settings.includeLinks) return content;
        const href = node.getAttribute('href').replace(/([()])/g, '\\$1');
        const title = (node.getAttribute('title') || '').replace(/\s+/g, ' ').trim();
        const target = '](' + href + (title ? ' "' + title.replace(/"/g, '\\"') + '"' : '') + ')';
        if (node.closest('h1, h2, h3, h4, h5, h6')) return '[' + content.replace(/\s+/g, ' ').trim() + target;
        if (!node.querySelector(BLOCK_SELECTOR)) return '[' + content + target;
        const lines = content.trim().split('\n');
        const [, marker, text] = lines[0].match(/^((?:#{1,6} |[-*+] +|\d+\. +|> )?)(.*)$/);
        lines[0] = marker + '[' + text + target;
        return '\n\n' + lines.join('\n') + '\n\n';
      }
    });

    // Turndown treats an unknown element as inline, so a custom element that
    // wraps blocks would glue a code fence to the text before it.
    turndownService.addRule('blockCustomElement', {
      filter: function(node) {
        return node.nodeName.includes('-') && !!node.querySelector(BLOCK_SELECTOR);
      },
      replacement: function(content) {
        return '\n\n' + content + '\n\n';
      }
    });

    turndownService.addRule('fencedCodeBlock', {
      filter: function(node) {
        return node.nodeName === 'PRE';
      },
      replacement: function(content, node) {
        const codeElement = node.querySelector('code');
        const languageClasses = [
          (codeElement && codeElement.getAttribute('class')) || '',
          node.getAttribute('class') || ''
        ].join(' ');
        const languageMatch = languageClasses.match(/(?:language|lang)-(\S+)/);
        const languageIdentifier = languageMatch ? languageMatch[1] : '';
        const codeContainer = (codeElement || node).cloneNode(true);

        // Syntax highlighters often emit <pre><span>...<br>...</span></pre>.
        // textContent preserves the highlighted text, but <br> needs explicit handling.
        const lineBreaks = codeContainer.querySelectorAll('br');
        lineBreaks.forEach(lineBreak => lineBreak.replaceWith('\n'));

        const code = codeContainer.textContent.replace(/\n$/, '');
        const fenceMatches = code.match(/^`{3,}/gm) || [];
        const fenceSize = fenceMatches.reduce(
          (size, fence) => Math.max(size, fence.length + 1),
          3
        );
        const fence = '`'.repeat(fenceSize);

        return (
          '\n\n' + fence + languageIdentifier + '\n' +
          code +
          '\n' + fence + '\n\n'
        );
      }
    });

    return turndownService;
  }

  // ==========================================================================
  // POST-PROCESSING
  // ==========================================================================

  // Whitespace fixes apply outside fenced code only: inside a fence a
  // "# comment" line is not a heading and blank lines are the code's own.
  const FENCED_BLOCK = /^[ \t]*((`|~)\2{2,})[^\n]*\n[\s\S]*?^[ \t]*\1\2*[ \t]*$/gm;

  function tidyMarkdown(markdown) {
    const tidy = text => text
      .replace(/[\u00A0\u202F]/g, ' ')
      .replace(/[\u200B\u2060\uFEFF\u00AD]/g, '')
      .replace(/^[ \t]+$/gm, '')
      .replace(/[ \t]+(?=\n\n|$)/g, '')
      .replace(/([^\n])(\n#{1,6} )/g, '$1\n\n$2')
      .replace(/\n{3,}/g, '\n\n');
    let result = '';
    let last = 0;
    for (const fence of markdown.matchAll(FENCED_BLOCK)) {
      result += tidy(markdown.slice(last, fence.index)) + fence[0];
      last = fence.index + fence[0].length;
    }
    return result + tidy(markdown.slice(last));
  }

  function postProcessMarkdown(markdown, settings, articleData, ctx) {
    markdown = tidyMarkdown(markdown).trim();

    if (settings.includeMetadata && settings.metadataFormat) {
      const metadataText = formatMetadata(settings.metadataFormat, articleData, ctx);
      if (metadataText) {
        markdown = markdown + '\n\n' + metadataText;
      }
    }

    return markdown;
  }

  function formatMetadata(template, articleData, ctx) {
    const pageTitle = (ctx && ctx.title) || '';
    const pageUrl = (ctx && ctx.url) || '';
    try {
      const metadata = {
        title: ((articleData && articleData.title) || pageTitle || 'Untitled').replace(/\s+/g, ' ').trim(),
        url: pageUrl,
        date: (articleData && articleData.publishedTime) || '',
        author: (articleData && articleData.author) || '',
        siteName: (articleData && articleData.siteName) || new URL(pageUrl).hostname,
        excerpt: (articleData && articleData.excerpt) || ''
      };

      let formatted = template;
      Object.entries(metadata).forEach(([key, value]) => {
        const placeholder = new RegExp(`\\{${key}\\}`, 'g');
        formatted = formatted.replace(placeholder, value);
      });

      return formatted;
    } catch (error) {
      console.error('Error formatting metadata:', error);
      return `---\nSource: [${pageTitle || 'Untitled'}](${pageUrl})`;
    }
  }

  // ==========================================================================
  // THE GENERIC CONVERSION
  // ==========================================================================

  // options:
  //   doc              the source document (live page, or a parsed one)
  //   url, title       the *source's* URL and title, never the host page's
  //   settings         the user settings object
  //   live             true when `doc` is a rendered page (default false)
  //   logger           { log, error } — DebugLog in the content script
  //   extractSelection optional () => Element, only the live page can do this
  //   appendNotes      optional string[] appended before the metadata block
  //
  // Returns { markdown, articleData, tokenCount, textLength, warnings }.
  function convertDocument(options) {
    const settings = (options && options.settings) || {};
    const doc = options.doc;
    if (!doc || !doc.documentElement) {
      throw new Error('No document to convert');
    }

    const ctx = {
      doc,
      url: options.url || '',
      title: options.title || '',
      live: options.live === true,
      logger: options.logger || NULL_LOGGER,
      baseURI: options.baseURI || doc.baseURI || options.url || ''
    };

    const docClone = doc.cloneNode(true);
    docClone.querySelectorAll('iframe').forEach((frame, i) => {
      frame.setAttribute('data-unshell-frame', String(i));
    });
    if (settings.contentScope !== 'selection' && docClone.body) {
      if (ctx.live) removeUndrawn(doc.body, docClone.body);
      removePageClutter(docClone.body, settings.contentScope === 'fullPage');
    }
    let content;
    let articleData = null;
    let textLength = 0;

    switch (settings.contentScope) {
      case 'fullPage':
        content = extractFullPageContent(docClone, ctx.url);
        textLength = ((content && content.textContent) || '').trim().length;
        break;
      case 'selection':
        if (typeof options.extractSelection !== 'function') {
          throw new Error('No text is selected');
        }
        content = options.extractSelection();
        textLength = ((content && content.textContent) || '').trim().length;
        break;
      case 'mainContent':
      default: {
        const result = extractMainContent(docClone, ctx);
        content = result.content;
        articleData = result.articleData;
        textLength = result.textLength;
        break;
      }
    }

    if (!content) {
      ctx.logger.log('Content extraction failed');
      throw new Error('No content could be extracted');
    }

    ctx.logger.log('Content extracted', { innerHTMLLength: (content.innerHTML || '').length });

    const contentSize = content.innerHTML.length;
    if (contentSize > LARGE_CONTENT_BYTES) {
      console.warn('Large content detected:', contentSize, 'bytes');
      ctx.logger.log('Large content detected', { size: contentSize });
    }

    // Extract iframes BEFORE cleanContent (which removes them). For the
    // mainContent scope they must come from the original document, because
    // Readability drops them.
    let iframeWarnings = [];
    if (settings.contentScope === 'mainContent') {
      iframeWarnings = extractAndReplaceIframesFromOriginal(ctx, content);
    }

    const cleanWarnings = cleanContent(ctx, content, settings);
    iframeWarnings = iframeWarnings.concat(cleanWarnings);

    ctx.logger.log('Iframe warnings', {
      count: iframeWarnings.length,
      types: iframeWarnings.map(w => w.type)
    });

    const turndownService = configureTurndownService(settings);

    try {
      let markdown = turndownService.turndown(content);

      if (!markdown || markdown.trim() === '') {
        throw new Error('Conversion resulted in empty markdown');
      }

      ctx.logger.log('Conversion successful', {
        markdownLength: markdown.length,
        hasTables: markdown.includes('|---')
      });

      // The page's own H1 is the title when it is the document title, or the
      // document title less its " | Site" suffix; an H1 in the page banner is
      // the site's logo. The clone is read because its heading permalinks are
      // gone. If the content keeps that H1 it is not repeated above it.
      if (settings.includeTitle) {
        const pageTitle = ((articleData && articleData.title) || ctx.title).replace(/\s+/g, ' ').trim();
        const textOf = heading => heading.textContent.replace(/\s+/g, ' ').trim();
        const heading = Array.from(docClone.querySelectorAll('h1')).find(h1 => {
          const text = textOf(h1);
          const banner = h1.closest('header, [role="banner"]');
          return !!text && !(banner && (banner.matches('[role="banner"]') || !banner.parentElement.closest(SECTIONING))) &&
            (text === pageTitle || (pageTitle.startsWith(text) && /^\s*[|\-–—:·»]/.test(pageTitle.slice(text.length))));
        });
        const title = heading ? textOf(heading) : pageTitle;
        if (title && !Array.from(content.querySelectorAll('h1')).some(h1 => textOf(h1) === title)) {
          markdown = `# ${title}\n\n${markdown}`;
        }
      }

      const crossOrigin = iframeWarnings.find(w => w.type === 'crossOriginIframe');
      if (crossOrigin) {
        markdown += `\n\n---\n> **Note:** This page contains ${crossOrigin.count} cross-origin iframe(s) that could not be accessed due to browser security policies. Some content may be missing. Links to these iframes have been preserved where possible.\n`;
        ctx.logger.log('Added iframe warning', { count: crossOrigin.count });
      }

      const unloaded = iframeWarnings.find(w => w.type === 'unloadedIframe');
      if (unloaded) {
        markdown += `\n\n---\n> **Note:** This page was captured from its server-rendered HTML, so the content of ${unloaded.count} embedded frame(s) was never loaded and is not included. Links to those frames have been preserved where possible.\n`;
        ctx.logger.log('Added unloaded-iframe warning', { count: unloaded.count });
      }

      // Notes the caller could only work out on the live page (the scroll pass)
      // land here, before the metadata block, so the metadata stays last.
      (options.appendNotes || []).forEach(note => {
        markdown += note;
      });

      return {
        markdown: postProcessMarkdown(markdown, settings, articleData, ctx),
        articleData,
        textLength,
        warnings: iframeWarnings
      };
    } catch (error) {
      ctx.logger.error('Conversion failed', error);
      console.error('Turndown conversion error:', error);

      if (contentSize > TRUNCATE_BYTES) {
        const simplifiedContent = doc.createElement('div');
        simplifiedContent.innerHTML = content.innerHTML.substring(0, TRUNCATE_BYTES);
        return {
          markdown: turndownService.turndown(simplifiedContent) +
            '\n\n---\n*Note: Content was truncated due to size limitations.*',
          articleData,
          textLength,
          warnings: iframeWarnings
        };
      }

      throw error;
    }
  }

  return {
    convertDocument,
    configureTurndownService,
    postProcessMarkdown,
    formatMetadata,
    estimateTokens
  };
})();

if (typeof window !== 'undefined') {
  window.UnshellConvert = UnshellConvert;
} else if (typeof self !== 'undefined') {
  self.UnshellConvert = UnshellConvert;
}

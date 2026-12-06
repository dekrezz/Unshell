/**
 * @jest-environment-options {"url": "https://news.example/story"}
 */
// Page conversion on an ad-heavy article: the clutter goes, the article stays,
// in both scopes. jsdom has no layout, so the live-only pass that drops
// undrawn subtrees does not run here.

const fs = require('fs');
const path = require('path');

window.Readability = require('../extension/libs/readability.js');
window.TurndownService = new Function(
  fs.readFileSync(path.join(__dirname, '../extension/libs/turndown.js'), 'utf8') +
  '\nreturn TurndownService;'
)();
require('../extension/convert-core.js');

const LEDE = 'The council approved the new transit plan on Tuesday after a long debate about ' +
  'funding, routes and the timeline for construction across the northern districts of the city. ';

const PAGE = `<head><title>Council approves transit plan | Daily Porridge</title></head><body>
<div id="onetrust-consent-sdk"><p>We use cookies to improve your experience.</p><button>Accept all</button></div>
<header><a href="/">Daily Porridge</a><nav><a href="/news">News</a> <a href="/weather">Weather</a></nav><button>Subscribe</button></header>
<main><article>
<h1>Council approves transit plan</h1>
<div class="share-bar"><a href="https://www.facebook.com/sharer/sharer.php?u=x">Facebook</a><a href="https://twitter.com/intent/tweet?url=x">Twitter</a><a href="mailto:?subject=x">Email</a></div>
<p>${LEDE}${LEDE}</p>
<div class="ad-slot"><p>Advertisement</p><div id="div-gpt-ad-123"></div><img src="https://px.example/p.gif" width="1" height="1"></div>
<p>${LEDE}Read the <a href="https://example.com/docs?id=5&utm_source=newsletter&fbclid=abc">full report</a>&nbsp;here.&#x200B;</p>
<div><p>Advertisement</p></div>
<div class="mw-heading"><h2>Advertising</h2></div>
<p>${LEDE}</p>
<h2 class="sc-dcJsrY kULjAD">Costs</h2>
<table><thead><tr><th>Line</th><th>Cost</th></tr></thead><tbody><tr><td>North</td><td>$1.2bn</td></tr><tr><td>East</td><td>$0.8bn</td></tr></tbody></table>
<div class="newsletter-signup"><h3>Get our newsletter</h3><form><input type="email"><button>Sign up</button></form></div>
<p>${LEDE}</p>
<pre><code class="language-bash"># fetch the data
curl -O https://example.com/data.csv


# count rows
wc -l data.csv</code></pre>
<figure><img src="/map.png" alt="Route map"><figcaption>The proposed northern route.</figcaption></figure>
<ul><li>Phase one opens in 2027</li><li>Phase two opens in 2029</li><li>Phase three is unfunded</li></ul>
<p><a href="https://example.com/photo"><img src="/thumb.jpg" alt="Thumb"></a> <a href="https://example.com/empty"></a></p>
<p><b><strong>Correction:</strong></b> an earlier version misstated the cost.</p>
</article></main>
<aside class="sidebar"><div class="trending"><h3>Most read</h3><ol><li><a href="/a">Story A headline here</a></li></ol></div></aside>
<div id="taboola-below-article"><a href="https://ads.example/x">You won't believe these celebrity homes</a></div>
<div class="OUTBRAIN"><a href="https://ob.example/y">Doctors hate this trick</a></div>
<iframe id="google_ads_iframe_1" src="https://securepubads.g.doubleclick.net/ad" width="300" height="250"></iframe>
<div id="comments"><h2>Comments</h2><p>First!</p></div>
<footer><p>Daily Porridge Ltd</p><a href="/privacy">Privacy</a></footer>
</body>`;

function convert(contentScope) {
  document.documentElement.innerHTML = PAGE;
  return window.UnshellConvert.convertDocument({
    doc: document,
    url: document.URL,
    title: document.title,
    settings: { contentScope, includeTitle: true, includeLinks: true, includeImages: true, preserveTables: true }
  }).markdown;
}

describe.each(['mainContent', 'fullPage'])('%s of an ad-heavy article', (scope) => {
  let markdown;
  beforeAll(() => { markdown = convert(scope); });

  it('drops consent, share, ad, newsletter, sponsored and comment blocks', () => {
    for (const junk of [
      'We use cookies', 'Accept all', 'facebook.com/sharer', 'twitter.com/intent', 'mailto:',
      'Advertisement', 'px.example', 'Get our newsletter', 'Sign up', 'celebrity homes',
      'Doctors hate', 'doubleclick', 'Embedded content', 'embedded frame', 'First!'
    ]) {
      expect([junk, markdown.includes(junk)]).toEqual([junk, false]);
    }
  });

  it('strips tracking parameters, empty links, doubled emphasis and invisible characters', () => {
    expect(markdown).toContain('[full report](https://example.com/docs?id=5) here.');
    for (const junk of ['utm_', 'fbclid', '[](', '****', '\u00a0', '\u200b']) {
      expect([junk, markdown.includes(junk)]).toEqual([junk, false]);
    }
    expect(markdown.replace(/```[\s\S]*?```/g, 'FENCE')).not.toMatch(/\n{3}/);
  });

  it('keeps the article: the title once, the table, the code verbatim, the figure and the list', () => {
    expect(markdown.startsWith('# Council approves transit plan\n')).toBe(true);
    expect(markdown.match(/^# Council approves transit plan$/gm)).toHaveLength(1);
    expect(markdown).toContain('\n## Advertising\n');
    expect(markdown).toContain('\n## Costs\n');
    expect(markdown).not.toContain('Daily Porridge');
    expect(markdown).toContain('| Line | Cost |\n| --- | --- |\n| North | $1.2bn |\n| East | $0.8bn |');
    expect(markdown).toContain('# fetch the data\ncurl -O https://example.com/data.csv\n\n\n# count rows\nwc -l data.csv\n```');
    expect(markdown).toContain('![Route map](https://news.example/map.png)');
    expect(markdown).toContain('The proposed northern route.');
    expect(markdown).toContain('-   Phase one opens in 2027\n-   Phase two opens in 2029\n-   Phase three is unfunded');
    expect(markdown).toContain('![Thumb](https://news.example/thumb.jpg)');
    expect(markdown).toContain('**Correction:** an earlier version');
  });
});

it('a full page also loses the site chrome around the article', () => {
  const markdown = convert('fullPage');
  for (const chrome of ['Weather', 'Subscribe', 'Most read', 'Story A headline', 'Privacy']) {
    expect([chrome, markdown.includes(chrome)]).toEqual([chrome, false]);
  }
});

/**
 * @jest-environment-options {"url": "https://gemini.google.com/app/0f1e2d3c4b5a"}
 */
// Copy Chat on a chat read from the page, opened at its newest turns.
//
// jsdom has no layout, so the thread is a container given a scrollHeight, a
// clientHeight and a scrollTop. It holds only the newest turns until it is
// scrolled to its top; the older ones arrive 100 ms later and the page keeps
// the reader's view where it was, the way Gemini loads history. It mounts only
// the turns in view and builds them anew on every scroll, the way a
// virtualised thread does. The copy waits at the top until history stops
// arriving, so this test takes about 4 s on real timers and has its own
// timeout.

const fs = require('fs');
const path = require('path');

window.TurndownService = new Function(
  fs.readFileSync(path.join(__dirname, '../extension/libs/turndown.js'), 'utf8') +
  '\nreturn TurndownService;'
)();
require('../extension/convert-core.js');
const UnshellChat = require('../extension/chat.js');

const createTurndown = () => window.UnshellConvert.configureTurndownService({ includeLinks: true });

// "continue" asked twice with different answers, and one exchange that is
// asked and answered word for word twice: every one of them is its own turn.
const EXCHANGES = [
  ['Write a story about a lighthouse keeper', 'The keeper lit the lamp.'],
  ['continue', 'A ship came out of the fog.'],
  ['continue', 'The ship reached the harbour.'],
  ['Thanks', 'You are welcome.'],
  ['Thanks', 'You are welcome.']
];
const TURNS = EXCHANGES.flatMap(([question, answer]) => [
  `<user-query>${question}</user-query>`,
  `<model-response>${answer}</model-response>`
]);
const TURN_HEIGHT = 300;
const VIEW_HEIGHT = 600;

describe('Copy Chat on a thread that loads history at its top and unmounts what is off screen', () => {
  it('copies every turn once, in order, and puts the reader back', async () => {
    document.body.innerHTML = '<div id="thread" style="overflow-y: auto"></div>';
    const scroller = document.getElementById('thread');
    let first = 6; // the three oldest exchanges are not loaded yet
    let loading = false;
    let position = 0;
    const height = () => (TURNS.length - first) * TURN_HEIGHT;
    const mount = () => {
      const top = first + Math.floor(position / TURN_HEIGHT);
      const bottom = Math.min(TURNS.length - 1, first + Math.floor((position + VIEW_HEIGHT - 1) / TURN_HEIGHT));
      scroller.innerHTML = TURNS.slice(top, bottom + 1).join('');
    };
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: height });
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: () => VIEW_HEIGHT });
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => position,
      set: (value) => {
        position = Math.max(0, Math.min(value, height() - VIEW_HEIGHT));
        mount();
        if (position === 0 && first > 0 && !loading) {
          loading = true;
          setTimeout(() => {
            first = 0;
            position += 6 * TURN_HEIGHT;
            loading = false;
            mount();
          }, 100);
        }
      }
    });
    position = height() - VIEW_HEIGHT - TURN_HEIGHT; // one turn above the end
    mount();
    const fromEnd = height() - VIEW_HEIGHT - position;

    const page = await UnshellChat.convert({ contentScope: 'chat', chatRangeMode: 'all' }, { createTurndown });

    expect(first).toBe(0);
    expect(page.markdown.split('\n\n---\n\n').slice(1)).toEqual(
      EXCHANGES.flatMap(([question, answer]) => [`### User\n\n${question}`, `### Assistant\n\n${answer}`])
    );
    expect(page.markdown).toContain('**Exchanges:** 5 of 5');
    expect(page.markdown).not.toContain('Incomplete');
    expect(page.notice).toBe('');
    expect(height() - VIEW_HEIGHT - position).toBe(fromEnd);
    expect(scroller.style.scrollBehavior).toBe('');
  }, 20000);

  // Every turn stays mounted under the same element, and the first answer's
  // relative time ticks once the walk has left the top.
  it('copies a turn whose text changes on screen during the walk once, and says so', async () => {
    document.body.innerHTML = `<div id="thread" style="overflow-y: auto">${TURNS.join('')}</div>`;
    const scroller = document.getElementById('thread');
    scroller.children[1].insertAdjacentHTML('beforeend', ' <span>1 min ago</span>');
    const time = scroller.querySelector('span');
    const height = TURNS.length * TURN_HEIGHT;
    let position = height - VIEW_HEIGHT;
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => height });
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: () => VIEW_HEIGHT });
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => position,
      set: (value) => {
        position = Math.max(0, Math.min(value, height - VIEW_HEIGHT));
        if (position > 400) time.textContent = '2 min ago';
      }
    });

    const page = await UnshellChat.convert({ contentScope: 'chat', chatRangeMode: 'all' }, { createTurndown });

    expect(page.markdown.split('\n\n---\n\n').slice(1)).toEqual(
      EXCHANGES.flatMap(([question, answer], index) => [
        `### User\n\n${question}`,
        `### Assistant\n\n${index === 0 ? `${answer} 2 min ago` : answer}`
      ])
    );
    expect(page.notice).toContain('messages changed while the chat was being read');
    expect(position).toBe(height - VIEW_HEIGHT);
  }, 20000);
});

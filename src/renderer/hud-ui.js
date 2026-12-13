/* HUD channels: each model panel at the top gets its own effect layer (hud.css draws each model's action while it
   works), and a click on a panel does the same as its key under the message box: add that model to, or leave it out
   of, your next message. The panel shows a ◆ while that model is picked. Loaded after shell-ui.js. */
'use strict';
(() => {
  const panels = () => document.querySelectorAll('#scope .ch[data-ch]');
  for (const ch of panels()) {
    if (!ch.querySelector('.ch-fx')) ch.insertAdjacentHTML('afterbegin', '<i class="ch-fx" aria-hidden="true"></i>');
    ch.setAttribute('role', 'button');
    ch.tabIndex = 0;
    const act = () => {
      const key = document.querySelector(`#keys .key[data-k="${ch.dataset.ch}"]`);
      if (!key) return;
      if (key.disabled) { if (typeof toast === 'function') toast(ch.dataset.ch === 'local' ? 'Set up your local model in Models first.' : 'That model is switched off in Settings → Models.'); return; }
      key.click();
    };
    ch.addEventListener('click', act);
    ch.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); act(); } });
  }
  // Mirror the keys: a panel is "picked" while its key is lit.
  function syncPicked() {
    for (const ch of panels()) {
      const key = document.querySelector(`#keys .key[data-k="${ch.dataset.ch}"]`);
      const on = !!key?.classList.contains('lit');
      ch.classList.toggle('picked', on);
      ch.setAttribute('aria-pressed', String(on));
      const name = ch.querySelector('.ch-name')?.textContent || ch.dataset.ch;
      ch.setAttribute('aria-label', `${name}: ${on ? 'answers your next message. Click to leave it out' : 'click to add it to your next message'}`);
    }
  }
  const keys = document.getElementById('keys');
  if (keys) new MutationObserver(syncPicked).observe(keys, { subtree: true, attributes: true, attributeFilter: ['class', 'disabled'] });
  syncPicked();
})();

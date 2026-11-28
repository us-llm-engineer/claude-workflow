
  // 1. live logs: a new log arrives every few seconds while the flyout is open and not paused
  const logs = document.getElementById('logs'); let n = 6, paused = false;
  const base = [
    ['05:44:10', 'Read the Piece 1 brief and the tick gate', [['T-19','doing','Wire the Layer view into the left panel'],['T-18','clear','The tick gate counts Reading references of the task']]],
    ['05:39:02', 'First six actions of the session', [['T-16','clear','Migration 077 moves old rows to the first task'],['T-15','doing','Write the tests for the drawer']]],
  ];
  const row = (t) => `<div class="tr"><span class="id">${t[0]}</span><span class="chip st-${t[1]}">${t[1]}</span><span>${t[2]}</span></div>`;
  const add = (time, title, trs, fresh) => { const d = document.createElement('div'); d.className = 'log' + (fresh ? ' new' : ''); d.innerHTML = `<div class="when"><span>Log #${n--} &middot; ${title}</span><span>${time}</span></div>` + trs.map(row).join(''); logs.prepend(d); };
  [...base].reverse().forEach(b => add(b[0], b[1], b[2], false));
  const samples = [['Ran the tests for the drawer', [['T-20','doing','Fix the drawer focus order'],['T-19','clear','The Layer view reads the left panel width']]], ['Reviewed the diff', [['T-21','pursuit','Check Esc handling on the drawer'],['T-14','confusing','Why does the tick gate refuse a task whose node is done?']]]];
  let k = 0; n = 5; const timer = setInterval(() => { if (paused) return; const s = samples[k++ % samples.length]; const now = new Date().toISOString().slice(11, 19); add(now, s[0], s[1], true); n = Math.max(n, 3); }, 6000);
  document.getElementById('pauselive').onclick = (e) => { paused = !paused; e.target.textContent = paused ? 'Resume' : 'Pause'; const f = document.getElementById('liveflag'); f.classList.toggle('off', paused); f.lastChild.textContent = paused ? 'PAUSED' : 'LIVE'; };
  document.getElementById('card1').onclick = () => document.getElementById('nw1').classList.toggle('pinned');
  // 3. modes
  const TXT = { craft: 'Craft: you and Claude shape all four graph types, Work items, dependencies and loops. The back-end only watches.', research: 'Research: the back-end orchestrates Claude. Only ask-gemini and the /notebook-hook Bash commands (plus a few you will pick) are allowed.', execution: 'Execution: the back-end picks the next Work node from Linked Graphs and node order, delegates its reading context, and alerts Claude if it idles on an unticked item.' };
  const T = [['manage_workflow','allow','lock','allow'],['manage_workflow_graph','allow','lock','lock'],['manage_lab_workflow','allow','lock','allow'],['visualize_coding_workflow','allow','lock','allow'],['research_peer_mcp','allow','lock','allow'],['ask-gemini','allow','allow','lock'],['Bash (/notebook-hook commands)','allow','allow','allow'],['Bash (everything else)','allow','lock','allow'],['Write / Edit','allow','lock','allow']];
  const tb = document.getElementById('modetable'); T.forEach(r => { const tr = document.createElement('tr'); tr.innerHTML = `<td>${r[0]}</td>` + r.slice(1).map(c => `<td class="${c}">${c === 'allow' ? 'allowed' : 'locked'}</td>`).join(''); tb.appendChild(tr); });
  const mb = document.getElementById('modebar'); const sel = (m) => { mb.querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', b.dataset.m === m)); document.getElementById('modetext').textContent = TXT[m]; };
  mb.querySelectorAll('button').forEach(b => b.onclick = () => sel(b.dataset.m)); sel('craft');
  // 5. tags
  document.querySelectorAll('#tagpick .tag').forEach(t => t.onclick = () => t.classList.toggle('sel'));
  // 7. drawer tabs and the warning on "let Claude fix"
  document.querySelectorAll('.tabs button').forEach(b => b.onclick = () => { document.querySelectorAll('.tabs button').forEach(x => x.setAttribute('aria-selected', x === b)); document.getElementById('pane-tui').hidden = b.dataset.t !== 'tui'; document.getElementById('pane-intervene').hidden = b.dataset.t !== 'intervene'; });
  document.getElementById('letfix').onchange = (e) => { if (e.target.checked && !confirm('Switch to bypass-permission edit mode? Claude may then edit files and run commands without asking.')) e.target.checked = false; };

// the buttons that used inline onclick (the page's policy allows no inline script)
document.querySelectorAll('[data-act="toggle-live"]').forEach(b => b.addEventListener('click', () => document.getElementById('livepop').classList.toggle('show')));
document.querySelectorAll('[data-act="close-live"]').forEach(b => b.addEventListener('click', () => document.getElementById('livepop').classList.remove('show')));

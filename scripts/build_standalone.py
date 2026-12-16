"""Bundle public/ into single HTML files.

  index.html             -> shared version (Supabase database, for GitHub Pages)
  standalone/Index.html  -> offline version (data kept in one browser)
"""
import os
root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
rd = lambda *p: open(os.path.join(root, *p), encoding='utf-8').read()
html0, css, js0 = rd('public', 'index.html'), rd('public', 'app.css'), rd('public', 'app.js')


def build(backend_file, shared):
    html, js = html0, js0
    backend = rd('standalone', backend_file)

    start = js.index('  async function api(method, url, body) {'); end = js.index('  // Disable a button')
    js = js[:start] + '''  async function api(method, url, body) {
    try {
      return await LocalBackend.request(method, url, body);
    } catch (e) {
      if (e.status === 401 && !url.includes('/auth/login')) { showLogin(); throw Object.assign(new Error('Please sign in'), { silent: true }); }
      throw Object.assign(new Error(e.message || 'Something went wrong'), { fields: e.fields });
    }
  }

''' + js[end:]

    start = js.index('  let es = null;'); end = js.index("  document.addEventListener('visibilitychange'")
    js = js[:start] + '''  let pollTimer = null; let storageHandler = null; let stopWatch = null;
  function onExternalChange() {
    if (!$('#tab-rooms').hidden) loadBoard();
    if (!$('#tab-checkin').hidden) loadCheckinList();
    const typing = dlg.open && dlg.contains(document.activeElement) && /INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName);
    if (dlg.open && state.openRoomId && !typing) openRoom(state.openRoomId, true);
  }
  function startLive() {
    stopLive();
    storageHandler = (e) => { if (e.key === LocalBackend.STORAGE_KEY) onExternalChange(); };
    window.addEventListener('storage', storageHandler);
    if (LocalBackend.watch) stopWatch = LocalBackend.watch(onExternalChange);
    $('#live').classList.add('on');
    pollTimer = setInterval(() => { if (!$('#tab-rooms').hidden && !document.hidden) loadBoard(); }, 60000);
  }
  function stopLive() {
    if (storageHandler) window.removeEventListener('storage', storageHandler);
    storageHandler = null;
    if (stopWatch) stopWatch(); stopWatch = null;
    clearInterval(pollTimer);
    $('#live')?.classList.remove('on');
  }
''' + js[end:]

    restore = '' if shared else '''
  let pendingBackup = null;
  $('#backup-file').addEventListener('change', (e) => {
    pendingBackup = e.target.files[0] || null;
    e.target.value = '';
    const btn = $('#backup-restore');
    if (pendingBackup) { btn.dataset.armed = '1'; btn.textContent = 'Tap again to replace ALL data'; btn.classList.add('btn-red'); }
  });
  $('#backup-restore').addEventListener('click', (e) => {
    const btn = e.currentTarget;
    if (!(pendingBackup && btn.dataset.armed === '1')) { $('#backup-file').click(); return; }
    delete btn.dataset.armed; btn.textContent = 'Restore from backup…'; btn.classList.remove('btn-red');
    const file = pendingBackup; pendingBackup = null;
    run(btn, async () => {
      await api('POST', '/api/backup', { text: await file.text() });
      toast('Backup restored');
      await api('GET', '/api/me').then(showApp).catch(() => showLogin());
    });
  });
'''
    js = js.replace("  // ---------- Live updates ----------", '''  // ---------- Backup ----------
  $('#backup-download').addEventListener('click', (e) => run(e.currentTarget, async () => {
    const text = await api('GET', '/api/backup');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    a.download = `hotel-backup-${state.today || 'today'}.json`;
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    toast('Backup downloaded');
  }));''' + restore + '''
  // ---------- Live updates ----------''', 1)

    html = html.replace('<link rel="stylesheet" href="/app.css">', '<style>\n' + css + '''
.hint { font-size: 13px; background: var(--surface-2); border-radius: 8px; padding: 8px 12px; color: var(--ink-2); }
.backup { display: grid; gap: 10px; }
</style>''')
    html = html.replace('<script src="/app.js"></script>', '<script>\n' + backend + '\n</script>\n<script>\n' + js + '\n</script>')
    html = html.replace('<button class="btn btn-primary btn-block" type="submit">Sign in</button>',
                        '<button class="btn btn-primary btn-block" type="submit">Sign in</button>\n      <p class="hint">First time? Sign in with <b>admin</b> / <b>admin123</b>, then change the password with “My password”.</p>')
    html = html.replace('<span class="live-text">Live</span>', '<span class="live-text">Live</span>' if shared else '<span class="live-text">Auto-update</span>')
    note = ('Rooms, guests and staff are stored in the hotel\'s shared online database, so every device sees the same data. Download a copy now and then for your records.'
            if shared else
            'All data is saved in this browser on this computer. Download a backup regularly, and use it to restore or to move to another computer.')
    buttons = '<button class="btn" id="backup-download">Download backup</button>' + ('' if shared else '''
            <button class="btn" id="backup-restore">Restore from backup…</button>
            <input type="file" id="backup-file" accept="application/json,.json" hidden>''')
    html = html.replace('''<div class="panel backup" data-backup hidden>
            <h2>Backup</h2>
          </div>''', f'''<div class="panel backup">
            <h2>Backup</h2>
            <p class="muted" style="margin:0">{note}</p>
            <div class="actions">
            {buttons}
            </div>
          </div>''')
    assert 'fetch(' not in js and 'EventSource' not in js
    return html


import sys
shared = build('supabase-backend.js', True)
open(os.path.join(root, 'index.html'), 'w', encoding='utf-8').write(shared)
print('index.html', len(shared))
# The offline file is frozen at v2 (no payments / room assignment). Rebuild it only on request.
if '--offline' in sys.argv:
    local = build('local-backend.js', False)
    open(os.path.join(root, 'standalone', 'Index.html'), 'w', encoding='utf-8').write(local)
    print('standalone/Index.html', len(local))

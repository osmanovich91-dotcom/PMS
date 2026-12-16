import re
import os
root=os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
src=os.path.join(root,'public')+'/'
html=open(src+'index.html').read(); css=open(src+'app.css').read(); js=open(src+'app.js').read()
backend=open(os.path.join(root,'standalone','local-backend.js')).read()

# --- api(): use in-browser backend ---
start=js.index('  async function api(method, url, body) {'); end=js.index('  // Disable a button')
js=js[:start]+'''  async function api(method, url, body) {
    try {
      return await LocalBackend.request(method, url, body);
    } catch (e) {
      if (e.status === 401 && !url.includes('/auth/login')) { showLogin(); throw Object.assign(new Error('Please sign in'), { silent: true }); }
      throw Object.assign(new Error(e.message || 'Something went wrong'), { fields: e.fields });
    }
  }

'''+js[end:]

# --- live updates: other tabs/windows on this computer via storage events ---
start=js.index('  let es = null;'); end=js.index("  document.addEventListener('visibilitychange'")
js=js[:start]+'''  let pollTimer = null; let storageHandler = null;
  function onExternalChange() {
    if (!$('#tab-rooms').hidden) loadBoard();
    const typing = dlg.open && dlg.contains(document.activeElement) && /INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName);
    if (dlg.open && state.openRoomId && !typing) openRoom(state.openRoomId, true);
  }
  function startLive() {
    stopLive();
    storageHandler = (e) => { if (e.key === LocalBackend.STORAGE_KEY) onExternalChange(); };
    window.addEventListener('storage', storageHandler);
    $('#live').classList.add('on');
    pollTimer = setInterval(() => { if (!$('#tab-rooms').hidden && !document.hidden) loadBoard(); }, 60000);
  }
  function stopLive() {
    if (storageHandler) window.removeEventListener('storage', storageHandler);
    storageHandler = null;
    clearInterval(pollTimer);
    $('#live')?.classList.remove('on');
  }
'''+js[end:]

# --- backup controls ---
js=js.replace("  // ---------- Live updates ----------", '''  // ---------- Backup ----------
  $('#backup-download').addEventListener('click', (e) => run(e.currentTarget, async () => {
    const text = await api('GET', '/api/backup');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    a.download = `hotel-backup-${state.today || 'today'}.json`;
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    toast('Backup downloaded');
  }));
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

  // ---------- Live updates ----------''')

# --- HTML changes ---
html=html.replace('<link rel="stylesheet" href="/app.css">','<style>\n'+css+'''
.hint { font-size: 13px; background: var(--bg); border-radius: 8px; padding: 8px 12px; color: var(--ink-2); }
.backup { display: grid; gap: 10px; }
</style>''')
html=html.replace('<script src="/app.js"></script>','<script>\n'+backend+'\n</script>\n<script>\n'+js+'\n</script>')
html=html.replace('<button class="btn btn-primary btn-block" type="submit">Sign in</button>','<button class="btn btn-primary btn-block" type="submit">Sign in</button>\n      <p class="hint">First time? Sign in with <b>admin</b> / <b>admin123</b>, then change the password on the Staff page.</p>')
html=html.replace('<span class="live-text">Live</span>','<span class="live-text">Auto-update</span>')
html=html.replace('title="Live updates"','title="Updates automatically, including other tabs on this computer"')
html=html.replace('''          <button class="btn btn-primary" type="submit">Create account</button>
        </form>''','''          <button class="btn btn-primary" type="submit">Create account</button>
        </form>
        <div class="panel backup">
          <h2>Backup</h2>
          <p class="muted" style="margin:0">All data is saved in this browser on this computer. Download a backup regularly, and use it to restore or to move to another computer.</p>
          <div class="actions">
            <button class="btn" id="backup-download">Download backup</button>
            <button class="btn" id="backup-restore">Restore from backup…</button>
            <input type="file" id="backup-file" accept="application/json,.json" hidden>
          </div>
        </div>''')
html=html.replace('<div class="staff-grid">','<div class="staff-grid">').replace('<form class="panel form" id="staff-form" novalidate>','<div style="display:grid;gap:16px"><form class="panel form" id="staff-form" novalidate>')
html=html.replace('''          </div>
        </div>
      </div>
    </section>

  </div>''','x')  # no-op guard
# close the extra wrapper div after backup panel
html=html.replace('''<input type="file" id="backup-file" accept="application/json,.json" hidden>
          </div>
        </div>''','''<input type="file" id="backup-file" accept="application/json,.json" hidden>
          </div>
        </div></div>''')
assert 'fetch(' not in js and 'EventSource' not in js
open(os.path.join(root,'standalone','Index.html'),'w').write(html)
open(os.path.join(root,'index.html'),'w').write(html)  # GitHub Pages entry
print(len(html))

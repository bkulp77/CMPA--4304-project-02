const STORAGE_KEY = 'bookInventoryCSV';
const tableBody = document.getElementById('table-body');
let inventoryData = [];
let lastRenderedRows = [];
let photoTargetRow = null;
const HEADERS = ['id','title','author','genre','format','year','isbn','status','quantity','room','bookshelf','shelf','image','summary','order','reader'];

function escapeCsvField(value) {
  if (value == null) return '';
  const s = String(value);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
function arrayToCsv(rows) {
  return [HEADERS.join(',')].concat((rows || []).map(row => HEADERS.map(h => escapeCsvField(row[h] ?? '')).join(','))).join('\n');
}
function parseCsv(text) {
  if (!text) return [];
  const rows = [];
  let i = 0;
  const len = text.length;
  function readField() {
    let field = '';
    if (text[i] === '"') {
      i++;
      while (i < len) {
        if (text[i] === '"' && text[i + 1] === '"') { field += '"'; i += 2; }
        else if (text[i] === '"') { i++; break; }
        else field += text[i++];
      }
    } else while (i < len && text[i] !== ',' && text[i] !== '\n' && text[i] !== '\r') field += text[i++];
    return field;
  }
  if (text.charCodeAt(0) === 0xFEFF) i = 1;
  while (i < len) {
    const row = [];
    while (i < len) { row.push(readField()); if (text[i] === ',') i++; else break; }
    if (text[i] === '\r') i++;
    if (text[i] === '\n') i++;
    if (row.length > 1 || (row.length === 1 && row[0] !== '')) rows.push(row);
  }
  if (rows.length < 2) return [];
  const headers = rows[0].map(h => h.trim().toLowerCase());
  return rows.slice(1).map(cols => {
    const obj = {};
    headers.forEach((h, idx) => { obj[h] = cols[idx] ?? ''; });
    obj.id = obj.id || String(Date.now() + Math.random());
    obj.quantity = parseInt(obj.quantity, 10) || 0;
    return obj;
  });
}
async function saveInventory() {
  const csv = arrayToCsv(inventoryData);
  const previous = localStorage.getItem(STORAGE_KEY) || '';
  if (previous.length > 1000 && csv.length < previous.length * 0.5) {
    if (!confirm('This save is much smaller than the shelf already stored. Continue only if you meant to delete books.')) throw new Error('Save cancelled.');
  }
  localStorage.setItem(STORAGE_KEY, csv);
}
function escapeHtml(value) {
  return String(value ?? '').replace(/&/g, '&').replace(/</g, '<').replace(/>/g, '>').replace(/"/g, '"');
}
function sortItems(rows) {
  rows.sort((a, b) => String(a.author || '').localeCompare(String(b.author || '')) || String(a.title || '').localeCompare(String(b.title || '')));
}
let pendingCoverImage = '';
let pendingSummary = '';

async function fetchCoverAsDataUrl(url) {
  try {
    const res = await fetch(url);
    if (!res.ok) return '';
    const blob = await res.blob();
    return await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsDataURL(blob);
    });
  } catch (e) {
    return '';
  }
}

async function enrichWithSummary(info) {
  if (info.summary && info.summary.length > 30) return info;
  if (!info.isbn && !info.title) return info;
  try {
    // Try Open Library work search for description
    const q = encodeURIComponent((info.title || '') + ' ' + (info.author || ''));
    const res = await fetch(`https://openlibrary.org/search.json?q=${q}&limit=1`);
    if (!res.ok) return info;
    const data = await res.json();
    const doc = (data.docs || [])[0];
    if (doc && doc.key) {
      const workRes = await fetch(`https://openlibrary.org${doc.key}.json`);
      if (workRes.ok) {
        const work = await workRes.json();
        const desc = work.description;
        const summary = typeof desc === 'string' ? desc : (desc && desc.value) || '';
        if (summary) info.summary = summary;
      }
    }
  } catch (e) { /* ignore */ }
  return info;
}

async function fillFromBookData(info, preferredIsbn) {
  document.getElementById('form-title').value = info.title || '';
  document.getElementById('form-author').value = info.author || '';
  document.getElementById('form-year').value = info.year || '';
  if (preferredIsbn) {
    document.getElementById('form-isbn').value = preferredIsbn;
  } else if (info.isbn) {
    document.getElementById('form-isbn').value = info.isbn;
  }
  const genreSelect = document.getElementById('form-genre');
  if (info.subjects && info.subjects.length) {
    const subjects = info.subjects.map(s => String(s).toLowerCase());
    const options = Array.from(genreSelect.options).map(o => o.value.toLowerCase());
    const match = options.find(opt => subjects.some(sub => sub.includes(opt) || opt.includes(sub)));
    if (match) genreSelect.value = genreSelect.options[options.indexOf(match)].value;
  }
  pendingCoverImage = '';
  pendingSummary = (info.summary || '').trim();
  if (info.coverUrl) {
    const dataUrl = await fetchCoverAsDataUrl(info.coverUrl);
    pendingCoverImage = dataUrl || info.coverUrl;
  }
}

async function tryGoogleBooks(cleanIsbn, title, author, year) {
  let q = '';
  if (cleanIsbn.length >= 10) {
    q = `isbn:${cleanIsbn}`;
  } else if (title || author) {
    const parts = [];
    if (title) parts.push(`intitle:${encodeURIComponent(title)}`);
    if (author) parts.push(`inauthor:${encodeURIComponent(author)}`);
    q = parts.join('+');
  } else return [];
  const url = `https://www.googleapis.com/books/v1/volumes?q=${q}&maxResults=5`;
  try {
    const res = await fetch(url);
    if (!res.ok) return [];
    const data = await res.json();
    const items = data.items || [];
    return items.map(item => {
      const vi = item.volumeInfo || {};
      const ids = vi.industryIdentifiers || [];
      const isbn13 = ids.find(i => i.type === 'ISBN_13');
      const isbn10 = ids.find(i => i.type === 'ISBN_10');
      const isbn = (isbn13 && isbn13.identifier) || (isbn10 && isbn10.identifier) || cleanIsbn || '';
      let coverUrl = '';
      if (vi.imageLinks) {
        coverUrl = (vi.imageLinks.thumbnail || vi.imageLinks.smallThumbnail || '').replace(/^http:/, 'https:');
        if (vi.imageLinks.small) coverUrl = vi.imageLinks.small.replace(/^http:/, 'https:');
      }
      let summary = vi.description || '';
      if (!summary && vi.subtitle) summary = vi.subtitle;
      if (!summary && item.searchInfo && item.searchInfo.textSnippet) {
        summary = item.searchInfo.textSnippet.replace(/<[^>]+>/g, '');
      }
      return {
        title: vi.title || '',
        author: (vi.authors && vi.authors[0]) || '',
        year: (vi.publishedDate || '').slice(0, 4),
        isbn,
        subjects: vi.categories || [],
        coverUrl,
        summary,
        source: 'Google Books'
      };
    }).filter(b => b.title);
  } catch (e) {
    return [];
  }
}

async function tryOpenLibrary(cleanIsbn, title, author, year) {
  const queries = [];
  if (cleanIsbn.length >= 10) {
    queries.push(`https://openlibrary.org/search.json?q=isbn:${cleanIsbn}&limit=8`);
  }
  if (title || author) {
    const parts = [];
    if (title) parts.push(title);
    if (author) parts.push(author);
    queries.push(`https://openlibrary.org/search.json?q=${encodeURIComponent(parts.join(' '))}&limit=8`);
    // Extra fallbacks for better Cornwell-style matches
    if (title && author) {
      queries.push(`https://openlibrary.org/search.json?title=${encodeURIComponent(title)}&author=${encodeURIComponent(author)}&limit=8`);
    }
    if (author && !title) {
      queries.push(`https://openlibrary.org/search.json?author=${encodeURIComponent(author)}&limit=10`);
    }
  }
  if (!queries.length) return [];
  const all = [];
  for (const url of queries) {
    try {
      const res = await fetch(url);
      if (!res.ok) continue;
      const data = await res.json();
      const docs = data.docs || [];
      docs.forEach(doc => {
        const isbnList = doc.isbn || [];
        const isbn13 = isbnList.find(i => String(i).replace(/[^0-9]/g, '').length === 13);
        const isbn = isbn13 || isbnList[0] || cleanIsbn || '';
        let coverUrl = '';
        if (doc.cover_i) coverUrl = `https://covers.openlibrary.org/b/id/${doc.cover_i}-L.jpg`;
        else if (isbn) coverUrl = `https://covers.openlibrary.org/b/isbn/${isbn}-L.jpg`;
        all.push({
          title: doc.title || '',
          author: (doc.author_name && doc.author_name[0]) || '',
          year: doc.first_publish_year || '',
          isbn,
          subjects: doc.subject || [],
          coverUrl,
          summary: '',
          source: 'Open Library'
        });
      });
      if (all.length) break; // stop at first successful query that returns results
    } catch (e) { /* try next */ }
  }
  // Dedupe
  const seen = new Set();
  return all.filter(b => {
    if (!b.title) return false;
    const key = (b.title + '|' + b.author).toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function showBookPicker(candidates, onSelect) {
  const existing = document.getElementById('book-picker');
  if (existing) existing.remove();
  const overlay = document.createElement('div');
  overlay.id = 'book-picker';
  overlay.className = 'modal-overlay';
  overlay.style.display = 'flex';
  overlay.innerHTML = `
    <div class="modal-content" style="max-width:640px;">
      <div class="modal-header">
        <h3>Select the correct book</h3>
        <button class="modal-close-x" type="button">&times;</button>
      </div>
      <div class="modal-body" style="max-height:70vh;overflow:auto;">
        ${candidates.map((c, i) => `
          <div class="picker-row" data-index="${i}" style="display:flex;gap:12px;padding:10px;border-bottom:1px solid #ddd;cursor:pointer;">
            <div style="width:60px;flex-shrink:0;">${c.coverUrl ? `<img src="${c.coverUrl}" style="width:60px;height:85px;object-fit:cover;border-radius:4px;">` : '<div style="width:60px;height:85px;background:#eee;display:flex;align-items:center;justify-content:center;">📖</div>'}</div>
            <div style="flex:1;">
              <strong>${escapeHtml(c.title)}</strong><br>
              ${escapeHtml(c.author)} · ${escapeHtml(c.year || '')}<br>
              <small>${escapeHtml(c.isbn || '')} · ${escapeHtml(c.source)}</small>
              ${c.summary ? `<p style="margin:6px 0 0;font-size:13px;color:#444;max-height:48px;overflow:hidden;">${escapeHtml(c.summary.slice(0, 140))}…</p>` : ''}
            </div>
          </div>
        `).join('')}
      </div>
    </div>
  `;
  document.body.appendChild(overlay);
  overlay.querySelector('.modal-close-x').addEventListener('click', () => overlay.remove());
  overlay.addEventListener('click', (e) => { if (e.target === overlay) overlay.remove(); });
  overlay.querySelectorAll('.picker-row').forEach(row => {
    row.addEventListener('click', () => {
      const idx = parseInt(row.dataset.index, 10);
      overlay.remove();
      onSelect(candidates[idx]);
    });
  });
}

async function lookupBook() {
  const isbnRaw = document.getElementById('form-isbn').value;
  const title = document.getElementById('form-title').value.trim();
  const author = document.getElementById('form-author').value.trim();
  const year = document.getElementById('form-year').value.trim();
  const cleanIsbn = String(isbnRaw || '').replace(/[^0-9Xx]/g, '').toUpperCase();

  const btn = document.getElementById('lookup-isbn-btn');
  const orig = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Looking up...';

  try {
    if (cleanIsbn.length < 10 && !title && !author) {
      alert('Enter an ISBN, or at least a title or author, then click Lookup.');
      return;
    }

    let candidates = [];
    try { candidates = await tryGoogleBooks(cleanIsbn, title, author, year); } catch (e) { candidates = []; }
    let ol = [];
    try { ol = await tryOpenLibrary(cleanIsbn, title, author, year); } catch (e) { ol = []; }
    const seen = new Set();
    candidates = [...candidates, ...ol].filter(c => {
      const key = (c.title + '|' + c.author).toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    if (!candidates.length) throw new Error('No matching books found');

    showBookPicker(candidates, async (info) => {
      info = await enrichWithSummary(info);
      await fillFromBookData(info, cleanIsbn.length >= 10 ? cleanIsbn : null);
      alert(`Selected from ${info.source}. Cover and summary will be saved with the book.`);
    });
  } catch (err) {
    alert('Could not look up book: ' + (err.message || err));
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
  }
}

document.getElementById('lookup-isbn-btn').addEventListener('click', lookupBook);

async function lookupExistingBook(row, btn) {
  if (btn) { btn.disabled = true; btn.textContent = '...'; }
  try {
    const cleanIsbn = String(row.isbn || '').replace(/[^0-9Xx]/g, '').toUpperCase();
    const title = row.title || '';
    const author = row.author || '';
    const year = row.year || '';
    if (cleanIsbn.length < 10 && !title && !author) {
      alert('This book needs an ISBN, title, or author to look up.');
      return;
    }
    let candidates = [];
    try { candidates = await tryGoogleBooks(cleanIsbn, title, author, year); } catch (e) { candidates = []; }
    let ol = [];
    try { ol = await tryOpenLibrary(cleanIsbn, title, author, year); } catch (e) { ol = []; }
    const seen = new Set();
    candidates = [...candidates, ...ol].filter(c => {
      const key = (c.title + '|' + c.author).toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    if (!candidates.length) throw new Error('No matching books found');

    showBookPicker(candidates, async (info) => {
      info = await enrichWithSummary(info);
      if (info.title) row.title = info.title;
      if (info.author) row.author = info.author;
      if (info.year) row.year = info.year;
      if (info.isbn && !row.isbn) row.isbn = info.isbn;
      if (info.summary && info.summary.length > 20) row.summary = info.summary;
      if (info.coverUrl) {
        const dataUrl = await fetchCoverAsDataUrl(info.coverUrl);
        row.image = dataUrl || info.coverUrl;
      }
      await saveInventory();
      renderCurrentView();
      alert(`Updated from ${info.source}.`);
    });
  } catch (err) {
    alert('Could not look up book: ' + (err.message || err));
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'Lookup'; }
  }
}

function readImage(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Could not read photo'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('Could not read photo'));
      img.onload = () => {
        const scale = Math.min(1, 640 / Math.max(img.width, img.height));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(img.width * scale));
        canvas.height = Math.max(1, Math.round(img.height * scale));
        canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL('image/jpeg', 0.72));
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}
function ensurePhotoPicker() {
  let input = document.getElementById('photo-picker');
  if (input) return input;
  input = document.createElement('input');
  input.type = 'file';
  input.accept = 'image/*';
  input.hidden = true;
  input.addEventListener('change', async () => {
    const file = input.files && input.files[0];
    const row = photoTargetRow;
    input.value = '';
    if (!file || !row) return;
    try { row.image = await readImage(file); await saveInventory(); renderCurrentView(); }
    catch (err) { alert('Could not save photo: ' + (err.message || err)); }
  });
  document.body.appendChild(input);
  return input;
}
function bindEditable(cell, row, field, display) {
  cell.classList.add('editable');
  cell.title = 'Tap to edit';
  cell.innerHTML = display;
  cell.addEventListener('click', (event) => {
    event.stopPropagation();
    if (cell.querySelector('input')) return;
    const input = document.createElement('input');
    input.type = 'text';
    input.enterKeyHint = 'done';
    input.value = row[field] == null ? '' : String(row[field]);
    input.className = 'cell-editor';
    cell.textContent = '';
    cell.appendChild(input);
    input.focus();
    let done = false;
    const finish = async (save) => {
      if (done) return;
      done = true;
      if (save) row[field] = input.value.trim();
      if (save) { try { await saveInventory(); } catch (err) { alert(err.message || err); } }
      renderCurrentView();
    };
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') { event.preventDefault(); finish(true); }
      if (event.key === 'Escape') finish(false);
    });
    input.addEventListener('blur', () => finish(true));
  });
}
const USERS_KEY = 'bookInventoryUsers';
function getStoredUsers() {
  try { return JSON.parse(localStorage.getItem(USERS_KEY) || '[]'); } catch (e) { return []; }
}
function getUsers() {
  const set = new Set(getStoredUsers());
  inventoryData.forEach(r => {
    const name = String(r.reader || '').trim();
    if (name) set.add(name);
  });
  return Array.from(set).sort();
}
document.getElementById('add-user-btn').addEventListener('click', () => {
  const input = document.getElementById('add-user-input');
  const name = input.value.trim();
  if (!name) return;
  const users = getStoredUsers();
  if (!users.includes(name)) {
    users.push(name);
    localStorage.setItem(USERS_KEY, JSON.stringify(users));
  }
  input.value = '';
  refreshUserFilter();
});
function getSelectedReaders(selectId) {
  const sel = document.getElementById(selectId);
  if (!sel) return '';
  return Array.from(sel.selectedOptions).map(o => o.value).filter(Boolean).join(', ');
}
function setSelectedReaders(selectId, value) {
  const sel = document.getElementById(selectId);
  if (!sel) return;
  const names = String(value || '').split(',').map(s => s.trim()).filter(Boolean);
  Array.from(sel.options).forEach(o => { o.selected = names.includes(o.value); });
}
function refreshUserFilter() {
  const users = getUsers();
  const opts = '<option value="">— Select —</option>' + users.map(u => `<option value="${escapeHtml(u)}">${escapeHtml(u)}</option>`).join('');
  ['form-reader', 'edit-reader', 'user-filter'].forEach(id => {
    const el = document.getElementById(id);
    if (!el) return;
    const current = el.value;
    if (id === 'user-filter') {
      el.innerHTML = '<option value="">All users</option>' + users.map(u => `<option value="${escapeHtml(u)}">${escapeHtml(u)}</option>`).join('');
    } else {
      el.innerHTML = opts;
    }
    if (current) el.value = current;
  });
}
document.getElementById('user-filter').addEventListener('change', applyUserFilter);
document.getElementById('user-mode').addEventListener('change', applyUserFilter);
function applyUserFilter() {
  const user = document.getElementById('user-filter').value;
  const mode = document.getElementById('user-mode').value;
  if (!user) {
    lastRenderedRows = [];
  } else if (mode === 'hasnot') {
    lastRenderedRows = inventoryData.filter(r => !String(r.reader || '').toLowerCase().split(',').map(s => s.trim()).includes(user.toLowerCase()) && String(r.status || '').toLowerCase() !== 'want');
  } else {
    lastRenderedRows = inventoryData.filter(r => String(r.reader || '').toLowerCase().split(',').map(s => s.trim()).includes(user.toLowerCase()));
  }
  document.getElementById('filter-banner').style.display = user ? 'block' : 'none';
  currentView = 'table';
  renderCurrentView();
}
function updateSummary(rows) {
  const dashboard = document.getElementById('summary');
  const statusTotals = {};
  let count = 0;
  let wishCount = 0;
  let unreadCount = 0;
  (inventoryData || []).forEach(row => {
    const qty = parseInt(row.quantity, 10) || 0;
    if (qty <= 0) return;
    const st = String(row.status || 'Unread').trim().toLowerCase();
    if (st === 'want') {
      wishCount += qty;
    } else {
      count += qty;
      const label = String(row.status || 'Unread').trim();
      statusTotals[label] = (statusTotals[label] || 0) + qty;
      if (!String(row.reader || '').trim()) unreadCount += qty;
    }
  });
  const statusCards = Object.keys(statusTotals).sort().map(st =>
    `<div class="summary-card filter-card" data-filter="status" data-value="${escapeHtml(st)}"><h4>${escapeHtml(st)}</h4><div class="summary-count">${statusTotals[st]}</div></div>`
  ).join('');
  dashboard.innerHTML = `<div class="summary-row">
    <div class="summary-card filter-card" data-filter="all"><h4>Books</h4><div class="summary-count">${count}</div></div>
    <div class="summary-card filter-card" data-filter="unread"><h4>No Reader</h4><div class="summary-count">${unreadCount}</div></div>
    ${statusCards}
    <div class="summary-card filter-card" data-filter="wish"><h4>Wish List</h4><div class="summary-count">${wishCount}</div></div>
  </div>
  <div id="filter-banner" style="display:none;margin-top:10px;">
    <button type="button" id="clear-filter-btn" class="notes-btn" style="background:#5E6A72;">← Show all books</button>
  </div>`;
  dashboard.querySelectorAll('.filter-card').forEach(card => {
    card.style.cursor = 'pointer';
    card.addEventListener('click', () => {
      const type = card.dataset.filter;
      const value = card.dataset.value || '';
      if (type === 'all') {
        lastRenderedRows = [];
        document.getElementById('search-box').value = '';
        document.getElementById('filter-banner').style.display = 'none';
        currentView = 'table';
      } else if (type === 'status') {
        lastRenderedRows = inventoryData.filter(r => String(r.status || '').toLowerCase() === value.toLowerCase());
        document.getElementById('filter-banner').style.display = 'block';
        currentView = 'table';
      } else if (type === 'wish') {
        currentView = 'wish';
        lastRenderedRows = [];
        document.getElementById('search-box').value = '';
        document.getElementById('filter-banner').style.display = 'none';
      } else if (type === 'unread') {
        lastRenderedRows = inventoryData.filter(r => !String(r.reader || '').trim() && String(r.status || '').toLowerCase() !== 'want');
        document.getElementById('filter-banner').style.display = 'block';
        currentView = 'table';
      }
      document.querySelectorAll('.view-btn').forEach(b => b.classList.remove('active'));
      if (currentView === 'wish') document.getElementById('view-wish-btn').classList.add('active');
      else document.getElementById('view-table-btn').classList.add('active');
      renderCurrentView();
    });
  });
  const clearBtn = document.getElementById('clear-filter-btn');
  if (clearBtn) {
    clearBtn.addEventListener('click', () => {
      lastRenderedRows = [];
      document.getElementById('search-box').value = '';
      document.getElementById('filter-banner').style.display = 'none';
      currentView = 'table';
      renderCurrentView();
    });
  }
}
function renderTable(rows) {
  lastRenderedRows = rows || [];
  updateSummary(rows);
  tableBody.innerHTML = '';
  if (!rows.length) {
    tableBody.innerHTML = '<tr><td colspan="12" style="text-align:center;padding:20px;color:#5E6A72;">The shelf is empty. Add a book above.</td></tr>';
    return;
  }
  rows.forEach(row => {
    const tr = document.createElement('tr');
    const imagePath = row.image ? String(row.image).trim() : '';
    const qty = 1;
    const copies = inventoryData.filter(b =>
      (b.isbn && row.isbn && b.isbn === row.isbn) ||
      (String(b.title||'').toLowerCase() === String(row.title||'').toLowerCase() && String(b.author||'').toLowerCase() === String(row.author||'').toLowerCase())
    );
    const copyNum = copies.length > 1 ? copies.findIndex(b => b.id === row.id) + 1 : 0;
    tr.innerHTML = `
      <td><div class="img-cell-wrapper" title="Click cover for details">${imagePath ? `<img src="${imagePath}" class="item-pic cover-thumb" alt="">` : '<div class="item-pic cover-thumb" style="display:flex;">📖</div>'}<span class="photo-edit-hint" title="Change photo">+</span></div></td>
      <td class="edit-title"></td><td class="edit-author"></td><td class="edit-genre"></td><td class="edit-format"></td><td class="edit-year"></td>
      <td class="edit-status"></td>
      <td class="edit-reader"></td>
      <td class="edit-room"></td>
      <td class="edit-bookshelf"></td>
      <td class="edit-shelf"></td>
      <td class="edit-summary"></td>
      <td><div class="row-actions"><button class="notes-btn next-btn" type="button">Next Read</button> <button class="notes-btn edit-btn" type="button">Edit</button> <button class="notes-btn lookup-row-btn" type="button">Lookup</button> <button class="notes-btn delete-row-btn" type="button" style="background:#8B3A3A;">Delete</button></div></td>`;
    tr.querySelector('.cover-thumb').addEventListener('click', (e) => {
      e.stopPropagation();
      openDetails(row);
    });
    tr.querySelector('.photo-edit-hint').addEventListener('click', (e) => {
      e.stopPropagation();
      photoTargetRow = row;
      ensurePhotoPicker().click();
    });
    bindEditable(tr.querySelector('.edit-title'), row, 'title', `${copyNum > 1 ? '<span class="dup-mark" title="Additional copy">Copy ' + copyNum + '</span> ' : ''}<strong>${escapeHtml(row.title || '')}</strong>`);
    bindEditable(tr.querySelector('.edit-author'), row, 'author', escapeHtml(row.author || ''));
    bindEditable(tr.querySelector('.edit-genre'), row, 'genre', escapeHtml(row.genre || ''));
    bindEditable(tr.querySelector('.edit-format'), row, 'format', escapeHtml(row.format || ''));
    bindEditable(tr.querySelector('.edit-year'), row, 'year', escapeHtml(row.year || ''));
    bindEditable(tr.querySelector('.edit-status'), row, 'status', escapeHtml(row.status || ''));
    bindEditable(tr.querySelector('.edit-reader'), row, 'reader', escapeHtml(row.reader || ''));
    bindEditable(tr.querySelector('.edit-room'), row, 'room', escapeHtml(row.room || ''));
    bindEditable(tr.querySelector('.edit-bookshelf'), row, 'bookshelf', escapeHtml(row.bookshelf || ''));
    bindEditable(tr.querySelector('.edit-shelf'), row, 'shelf', escapeHtml(row.shelf || ''));
    bindEditable(tr.querySelector('.edit-summary'), row, 'summary', escapeHtml((row.summary || '').slice(0, 60) + ((row.summary || '').length > 60 ? '…' : '')));
    tr.querySelector('.edit-btn').addEventListener('click', () => openEdit(row));
    tr.querySelector('.next-btn').addEventListener('click', async () => {
      row.status = 'Next to Read';
      await saveInventory();
      renderCurrentView();
    });
    tr.querySelector('.lookup-row-btn').addEventListener('click', (e) => lookupExistingBook(row, e.target));
    tr.querySelector('.delete-row-btn').addEventListener('click', async () => {
      if (!confirm(`Delete “${row.title || 'this book'}”?`)) return;
      inventoryData = inventoryData.filter(item => item.id !== row.id);
      await saveInventory();
      renderCurrentView();
    });
    tableBody.appendChild(tr);
  });
}
function renderShelf(rows) {
  const board = document.getElementById('shelf-board');
  board.innerHTML = '';
  if (!rows.length) {
    board.innerHTML = '<p style="text-align:center;color:#5E6A72;padding:20px;">No books to show on the shelf. Add some above.</p>';
    return;
  }
  const groups = {};
  rows.forEach(row => {
    const room = row.room || 'Unassigned';
    const bookshelf = row.bookshelf || 'Unassigned';
    const shelf = row.shelf || '1';
    const key = `${room}|||${bookshelf}|||${shelf}`;
    if (!groups[key]) groups[key] = { room, bookshelf, shelf, books: [] };
    groups[key].books.push(row);
  });
  const sortedKeys = Object.keys(groups).sort();
  sortedKeys.forEach(key => {
    const g = groups[key];
    g.books.sort((a, b) => (parseInt(a.order, 10) || 0) - (parseInt(b.order, 10) || 0));
    const unit = document.createElement('div');
    unit.className = 'shelf-unit';
    unit.innerHTML = `<div class="shelf-label"><span>${escapeHtml(g.room)} · ${escapeHtml(g.bookshelf)} · Shelf ${escapeHtml(g.shelf)}</span><span>${g.books.length} book${g.books.length === 1 ? '' : 's'}</span></div><div class="shelf-plank"></div>`;
    const plank = unit.querySelector('.shelf-plank');
    g.books.forEach((book, idx) => {
      if (!book.order) book.order = idx;
      const spine = document.createElement('div');
      spine.className = 'spine';
      spine.draggable = true;
      spine.dataset.id = book.id;
      const status = String(book.status || '').toLowerCase();
      if (status === 'reading') spine.classList.add('reading');
      else if (status === 'read') spine.classList.add('read');
      else if (status === 'want') spine.classList.add('want');
      spine.title = `${book.title || ''} by ${book.author || ''}`;
      const titleText = (book.title || 'Untitled').slice(0, 16);
      const authorText = (book.author || '').split(' ').pop().slice(0, 12);
      if (book.image) {
        spine.style.backgroundImage = `url("${book.image}")`;
        spine.style.backgroundSize = 'cover';
        spine.style.backgroundPosition = 'center';
        spine.innerHTML = `<span class="spine-text">${escapeHtml(titleText)}${authorText ? '<br><span style="font-weight:500;opacity:.85;">' + escapeHtml(authorText) + '</span>' : ''}</span>`;
      } else {
        spine.innerHTML = `<span class="spine-text">${escapeHtml(titleText)}${authorText ? '<br><span style="font-weight:500;opacity:.85;">' + escapeHtml(authorText) + '</span>' : ''}</span>`;
      }
      spine.addEventListener('click', (e) => {
        e.stopPropagation();
        openDetails(book);
      });
      spine.addEventListener('dragstart', (e) => {
        e.dataTransfer.setData('text/plain', book.id);
        spine.classList.add('dragging');
      });
      spine.addEventListener('dragend', () => spine.classList.remove('dragging'));
      plank.appendChild(spine);
    });
    plank.addEventListener('dragover', (e) => {
      e.preventDefault();
      plank.classList.add('drag-over');
    });
    plank.addEventListener('dragleave', () => plank.classList.remove('drag-over'));
    plank.addEventListener('drop', async (e) => {
      e.preventDefault();
      plank.classList.remove('drag-over');
      const id = e.dataTransfer.getData('text/plain');
      const dragged = inventoryData.find(b => String(b.id) === id);
      if (!dragged) return;
      const spineEl = document.querySelector(`.spine[data-id="${id}"]`);
      if (!spineEl) return;
      // Instant visual move
      const after = Array.from(plank.querySelectorAll('.spine')).find(s => {
        const rect = s.getBoundingClientRect();
        return e.clientX < rect.left + rect.width / 2;
      });
      if (after && after !== spineEl) plank.insertBefore(spineEl, after);
      else plank.appendChild(spineEl);
      // Update data
      dragged.room = g.room;
      dragged.bookshelf = g.bookshelf;
      dragged.shelf = g.shelf;
      Array.from(plank.querySelectorAll('.spine')).forEach((s, i) => {
        const b = inventoryData.find(x => String(x.id) === s.dataset.id);
        if (b) b.order = i;
      });
      await saveInventory();
      // Stay on shelf view after reorder
      if (currentView === 'shelf') renderShelf(inventoryData.filter(r => String(r.status || '').toLowerCase() !== 'want'));
      else renderCurrentView();
    });
    board.appendChild(unit);
  });
}
let currentView = 'table';
function renderCurrentView() {
  const searchVal = (document.getElementById('search-box').value || '').trim();
  let base = inventoryData;
  if (searchVal && lastRenderedRows && lastRenderedRows.length) {
    base = lastRenderedRows;
  } else if (!searchVal && lastRenderedRows && lastRenderedRows.length && lastRenderedRows !== inventoryData) {
    base = lastRenderedRows;
  }
  const owned = base.filter(r => String(r.status || '').toLowerCase() !== 'want');
  const wanted = base.filter(r => String(r.status || '').toLowerCase() === 'want');
  const nextToRead = base.filter(r => String(r.status || '').toLowerCase() === 'next to read');
  updateSummary(inventoryData.filter(r => String(r.status || '').toLowerCase() !== 'want'));
  document.getElementById('table-view').style.display = 'none';
  document.getElementById('shelf-view').style.display = 'none';
  const wishView = document.getElementById('wish-view');
  const nextView = document.getElementById('next-view');
  if (wishView) wishView.style.display = 'none';
  if (nextView) nextView.style.display = 'none';
  if (currentView === 'shelf') {
    document.getElementById('shelf-view').style.display = 'block';
    renderShelf(owned);
  } else if (currentView === 'wish') {
    if (wishView) wishView.style.display = 'block';
    renderWish(wanted);
  } else if (currentView === 'next') {
    if (nextView) nextView.style.display = 'block';
    renderNext(nextToRead);
  } else {
    document.getElementById('table-view').style.display = 'block';
    renderTable(owned);
  }
}
document.getElementById('view-table-btn').addEventListener('click', () => {
  currentView = 'table';
  document.getElementById('view-table-btn').classList.add('active');
  document.getElementById('view-shelf-btn').classList.remove('active');
  document.getElementById('view-wish-btn').classList.remove('active');
  renderCurrentView();
});
document.getElementById('view-shelf-btn').addEventListener('click', () => {
  currentView = 'shelf';
  document.getElementById('view-shelf-btn').classList.add('active');
  document.getElementById('view-table-btn').classList.remove('active');
  document.getElementById('view-wish-btn').classList.remove('active');
  renderCurrentView();
});
document.getElementById('view-wish-btn').addEventListener('click', () => {
  currentView = 'wish';
  lastRenderedRows = [];
  document.getElementById('search-box').value = '';
  const banner = document.getElementById('filter-banner');
  if (banner) banner.style.display = 'none';
  document.getElementById('view-wish-btn').classList.add('active');
  document.getElementById('view-table-btn').classList.remove('active');
  document.getElementById('view-shelf-btn').classList.remove('active');
  document.getElementById('view-next-btn').classList.remove('active');
  renderCurrentView();
});
document.getElementById('view-next-btn').addEventListener('click', () => {
  currentView = 'next';
  document.getElementById('view-next-btn').classList.add('active');
  document.getElementById('view-table-btn').classList.remove('active');
  document.getElementById('view-shelf-btn').classList.remove('active');
  document.getElementById('view-wish-btn').classList.remove('active');
  renderCurrentView();
});

function renderNext(rows) {
  const board = document.getElementById('next-board');
  board.innerHTML = '';
  if (!rows.length) {
    board.innerHTML = '<p style="text-align:center;color:#5E6A72;padding:20px;">Next to Read is empty. Set a book’s status to “Next to Read”.</p>';
    return;
  }
  rows.sort((a, b) => (parseInt(a.order, 10) || 0) - (parseInt(b.order, 10) || 0));
  rows.forEach((book, idx) => {
    const card = document.createElement('div');
    card.className = 'wish-card next-card';
    card.draggable = true;
    card.dataset.id = book.id;
    const img = book.image ? `<img src="${book.image}" alt="" class="wish-cover" style="cursor:pointer;">` : '<div class="item-pic wish-cover" style="width:50px;height:70px;cursor:pointer;">📖</div>';
    card.innerHTML = `
      <span class="next-num" style="font-weight:800;min-width:28px;color:#2F5D50;font-size:18px;">${idx + 1}</span>
      ${img}
      <div style="flex:1;">
        <strong>${escapeHtml(book.title || 'Untitled')}</strong><br>
        <small>${escapeHtml(book.author || '')} · ${escapeHtml(book.year || '')}</small>
        <div class="wish-actions">
          <button type="button" class="notes-btn start-btn">Start Reading</button>
          <button type="button" class="notes-btn edit-next-btn">Edit</button>
          <button type="button" class="notes-btn remove-next-btn">Remove</button>
        </div>
      </div>`;
    const cover = card.querySelector('.wish-cover');
    if (cover) cover.addEventListener('click', (e) => { e.stopPropagation(); openDetails(book); });
    card.querySelector('.start-btn').addEventListener('click', async (e) => {
      e.stopPropagation();
      book.status = 'Reading';
      await saveInventory();
      renderCurrentView();
    });
    card.querySelector('.edit-next-btn').addEventListener('click', (e) => { e.stopPropagation(); openEdit(book); });
    card.querySelector('.remove-next-btn').addEventListener('click', async (e) => {
      e.stopPropagation();
      book.status = 'Unread';
      await saveInventory();
      renderCurrentView();
    });
    card.addEventListener('dragstart', (e) => {
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', book.id);
      setTimeout(() => card.classList.add('dragging'), 0);
    });
    card.addEventListener('dragend', () => card.classList.remove('dragging'));
    card.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      const dragging = board.querySelector('.dragging');
      if (!dragging || dragging === card) return;
      const rect = card.getBoundingClientRect();
      const after = e.clientY > rect.top + rect.height / 2;
      if (after) card.parentNode.insertBefore(dragging, card.nextSibling);
      else card.parentNode.insertBefore(dragging, card);
    });
    board.appendChild(card);
  });
  board.addEventListener('dragover', (e) => e.preventDefault());
  board.addEventListener('drop', async (e) => {
    e.preventDefault();
    // Update numbers and save order
    Array.from(board.querySelectorAll('.next-card')).forEach((c, i) => {
      const num = c.querySelector('.next-num');
      if (num) num.textContent = i + 1;
      const b = inventoryData.find(x => String(x.id) === c.dataset.id);
      if (b) b.order = i;
    });
    await saveInventory();
  });
}

function renderWish(rows) {
  const board = document.getElementById('wish-board');
  if (!board) return;
  board.innerHTML = '';
  if (!rows || !rows.length) {
    board.innerHTML = '<p style="text-align:center;color:#5E6A72;padding:20px;">Wish list is empty. Add a book with status “Want”.</p>';
    return;
  }
  rows.forEach(book => {
    const card = document.createElement('div');
    card.className = 'wish-card';
    const img = book.image ? `<img src="${book.image}" alt="" class="wish-cover" style="cursor:pointer;">` : '<div class="item-pic wish-cover" style="width:50px;height:70px;cursor:pointer;">📖</div>';
    card.innerHTML = `
      ${img}
      <div style="flex:1;">
        <strong>${escapeHtml(book.title || 'Untitled')}</strong><br>
        <small>${escapeHtml(book.author || '')} · ${escapeHtml(book.year || '')}</small>
        <div class="wish-actions">
          <button type="button" class="notes-btn move-btn">Move to Inventory</button>
          <button type="button" class="notes-btn edit-wish-btn">Edit</button>
          <button type="button" class="notes-btn del-wish-btn" style="background:#8B3A3A;">Delete</button>
        </div>
      </div>`;
    const cover = card.querySelector('.wish-cover');
    if (cover) cover.addEventListener('click', () => openDetails(book));
    card.querySelector('.move-btn').addEventListener('click', async () => {
      book.status = 'Unread';
      await saveInventory();
      renderCurrentView();
    });
    card.querySelector('.edit-wish-btn').addEventListener('click', () => openEdit(book));
    card.querySelector('.del-wish-btn').addEventListener('click', async () => {
      if (!confirm('Remove this book from the wish list?')) return;
      inventoryData = inventoryData.filter(item => item.id !== book.id);
      await saveInventory();
      renderCurrentView();
    });
    board.appendChild(card);
  });
}
function openDetails(book) {
  try {
    const modal = document.getElementById('details-modal');
    if (!modal) return;
    document.getElementById('details-title').textContent = book.title || 'Book details';
    const coverEl = document.getElementById('details-cover');
    if (book.image) {
      coverEl.innerHTML = `<img src="${book.image}" alt="">`;
    } else {
      coverEl.innerHTML = `<div class="item-pic" style="width:120px;height:170px;font-size:48px;">📖</div>`;
    }
    const info = document.getElementById('details-info');
    info.innerHTML = `
      <h4>${escapeHtml(book.title || 'Untitled')}</h4>
      <p><strong>${escapeHtml(book.author || 'Unknown author')}</strong> · ${escapeHtml(book.year || '')}</p>
      <p>${escapeHtml(book.genre || '')} · ${escapeHtml(book.format || '')} · ${escapeHtml(book.status || '')}</p>
      <p>${escapeHtml(book.room || '')} / ${escapeHtml(book.bookshelf || '')} / Shelf ${escapeHtml(book.shelf || '')}</p>
      <p class="summary">${escapeHtml(book.summary || 'No summary available.')}</p>
    `;
    modal.style.display = 'flex';
  } catch (e) {
    console.error(e);
  }
}
document.getElementById('close-details-btn').addEventListener('click', () => {
  document.getElementById('details-modal').style.display = 'none';
});
document.getElementById('details-modal').addEventListener('click', (e) => {
  if (e.target.id === 'details-modal') e.target.style.display = 'none';
});

function openEdit(row) {
  document.getElementById('edit-id').value = row.id;
  document.getElementById('edit-title').textContent = `Edit ${row.title || 'book'}`;
  document.getElementById('edit-title-field').value = row.title || '';
  document.getElementById('edit-author').value = row.author || '';
  document.getElementById('edit-genre').value = row.genre || '';
  document.getElementById('edit-format').value = row.format || '';
  document.getElementById('edit-year').value = row.year || '';
  document.getElementById('edit-isbn').value = row.isbn || '';
  document.getElementById('edit-status').value = row.status || '';
  document.getElementById('edit-reader').value = '';
  setSelectedReaders('edit-reader', row.reader);
  document.getElementById('edit-room').value = row.room || '';
  document.getElementById('edit-bookshelf').value = row.bookshelf || '';
  document.getElementById('edit-shelf').value = row.shelf || '';
  document.getElementById('edit-summary').value = row.summary || '';
  document.getElementById('edit-modal').style.display = 'flex';
}
document.getElementById('close-edit-btn').addEventListener('click', () => { document.getElementById('edit-modal').style.display = 'none'; });
document.getElementById('save-edit-btn').addEventListener('click', async () => {
  const match = inventoryData.find(item => String(item.id) === document.getElementById('edit-id').value);
  if (!match) return;
  match.title = document.getElementById('edit-title-field').value.trim();
  match.author = document.getElementById('edit-author').value.trim();
  match.genre = document.getElementById('edit-genre').value.trim();
  match.format = document.getElementById('edit-format').value.trim();
  match.year = document.getElementById('edit-year').value.trim();
  match.isbn = document.getElementById('edit-isbn').value.trim();
  match.status = document.getElementById('edit-status').value.trim();
  match.reader = getSelectedReaders('edit-reader');
  match.room = document.getElementById('edit-room').value.trim();
  match.bookshelf = document.getElementById('edit-bookshelf').value.trim();
  match.shelf = document.getElementById('edit-shelf').value.trim();
  match.summary = document.getElementById('edit-summary').value.trim();
  await saveInventory();
  document.getElementById('edit-modal').style.display = 'none';
  sortItems(inventoryData);
  lastRenderedRows = inventoryData;
  renderCurrentView();
});
document.getElementById('item-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = event.target.querySelector('button[type="submit"]');
  button.disabled = true;
  const title = document.getElementById('form-title').value.trim();
  const author = document.getElementById('form-author').value.trim();
  const isbn = document.getElementById('form-isbn').value.trim();
  const existing = inventoryData.find(b =>
    (isbn && b.isbn && b.isbn === isbn) ||
    (title && String(b.title||'').toLowerCase() === title.toLowerCase() && String(b.author||'').toLowerCase() === author.toLowerCase())
  );
  if (existing) {
    const loc = [existing.room, existing.bookshelf, existing.shelf].filter(Boolean).join(' / ') || 'unknown location';
    const addAnother = confirm(`You already have “${existing.title}” by ${existing.author} (${loc}).\n\nAdd a second copy with a different location?`);
    if (!addAnother) { button.disabled = false; return; }
  }
  let image = pendingCoverImage || '';
  const file = document.getElementById('form-image').files[0];
  if (file) { try { image = await readImage(file); } catch (err) { alert('Could not process photo. Saving without it.'); } }
  inventoryData.push({
    id: String(Date.now()),
    title,
    author,
    genre: document.getElementById('form-genre').value,
    format: document.getElementById('form-format').value,
    year: document.getElementById('form-year').value.trim(),
    isbn,
    status: document.getElementById('form-status').value,
    reader: getSelectedReaders('form-reader'),
    quantity: 1,
    room: document.getElementById('form-room').value.trim(),
    bookshelf: document.getElementById('form-bookshelf').value.trim(),
    shelf: document.getElementById('form-shelf').value.trim(),
    image,
    summary: pendingSummary || ''
  });
  pendingCoverImage = '';
  pendingSummary = '';
  await saveInventory();
  event.target.reset();
  button.disabled = false;
  sortItems(inventoryData);
  lastRenderedRows = inventoryData;
  renderCurrentView();
});
let currentSort = { field: '', dir: 1 };
document.querySelectorAll('th[data-sort]').forEach(th => {
  th.addEventListener('click', () => {
    const field = th.dataset.sort;
    if (currentSort.field === field) currentSort.dir *= -1;
    else { currentSort.field = field; currentSort.dir = 1; }
    document.querySelectorAll('th[data-sort]').forEach(h => h.classList.remove('sort-asc', 'sort-desc'));
    th.classList.add(currentSort.dir === 1 ? 'sort-asc' : 'sort-desc');
    const sorter = (a, b) => {
      let va = a[field] ?? '';
      let vb = b[field] ?? '';
      if (field === 'quantity' || field === 'year') {
        va = parseFloat(va) || 0;
        vb = parseFloat(vb) || 0;
        return (va - vb) * currentSort.dir;
      }
      return String(va).localeCompare(String(vb), undefined, { numeric: true, sensitivity: 'base' }) * currentSort.dir;
    };
    inventoryData.sort(sorter);
    if (lastRenderedRows && lastRenderedRows.length) lastRenderedRows.sort(sorter);
    renderCurrentView();
  });
});
document.getElementById('search-box').addEventListener('input', (event) => {
  const query = event.target.value.toLowerCase().trim();
  if (!query) {
    lastRenderedRows = [];
  } else {
    lastRenderedRows = inventoryData.filter(row => ['title','author','genre','format','year','isbn','status','room','bookshelf','shelf','summary','reader'].some(field => String(row[field] || '').toLowerCase().includes(query)));
  }
  renderCurrentView();
});
document.getElementById('csv-download-btn').addEventListener('click', () => {
  const csv = arrayToCsv(inventoryData);
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'book-inventory.csv';
  a.click();
  URL.revokeObjectURL(url);
});
document.getElementById('csv-upload-input').addEventListener('change', async (event) => {
  const file = event.target.files && event.target.files[0];
  event.target.value = '';
  if (!file) return;
  try {
    const text = await file.text();
    const parsed = parseCsv(text);
    if (!parsed.length) { alert('No books found in that CSV.'); return; }
    if (!confirm(`Replace current inventory with ${parsed.length} book(s) from the file?`)) return;
    inventoryData = parsed;
    sortItems(inventoryData);
    await saveInventory();
    lastRenderedRows = inventoryData;
    renderCurrentView();
    alert('Inventory imported.');
  } catch (err) {
    alert('Could not import CSV: ' + (err.message || err));
  }
});
inventoryData = parseCsv(localStorage.getItem(STORAGE_KEY) || '');
sortItems(inventoryData);
lastRenderedRows = inventoryData;
renderCurrentView();
refreshUserFilter();

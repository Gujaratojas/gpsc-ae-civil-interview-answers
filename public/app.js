'use strict';
(function () {
  var MAX_BYTES = 5 * 1024 * 1024;
  var EXTS = ['.txt', '.pdf', '.docx'];
  var $ = function (id) { return document.getElementById(id); };
  var drop = $('drop'), fileInput = $('file'), fileName = $('fileName'), textEl = $('text');
  var analyzeBtn = $('analyze'), loading = $('loading'), errorEl = $('error');
  var wrap = $('results-wrap'), resultsEl = $('results');
  var selectedFile = null;
  var current = [];

  function showError(msg) {
    errorEl.textContent = msg || '';
    errorEl.hidden = !msg;
  }

  function extOf(name) {
    var i = name.lastIndexOf('.');
    return i < 0 ? '' : name.slice(i).toLowerCase();
  }

  function setFile(f) {
    showError('');
    if (!f) { selectedFile = null; fileName.textContent = ''; return; }
    selectedFile = null; fileName.textContent = '';
    if (EXTS.indexOf(extOf(f.name)) < 0) {
      showError('Unsupported file type. Use .txt, .docx or .pdf. / અસમર્થિત ફાઇલ પ્રકાર.');
      return;
    }
    if (f.size > MAX_BYTES) {
      showError('File is larger than 5 MB. / ફાઇલ 5 MB થી મોટી છે.');
      return;
    }
    selectedFile = f;
    fileName.textContent = f.name;
  }

  drop.addEventListener('click', function () { fileInput.click(); });
  drop.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); }
  });
  fileInput.addEventListener('change', function () { setFile(fileInput.files[0]); });
  ['dragenter', 'dragover'].forEach(function (ev) {
    drop.addEventListener(ev, function (e) { e.preventDefault(); drop.classList.add('over'); });
  });
  ['dragleave', 'drop'].forEach(function (ev) {
    drop.addEventListener(ev, function (e) { e.preventDefault(); drop.classList.remove('over'); });
  });
  drop.addEventListener('drop', function (e) {
    if (e.dataTransfer && e.dataTransfer.files.length) setFile(e.dataTransfer.files[0]);
  });

  $('clear').addEventListener('click', function () {
    textEl.value = ''; fileInput.value = ''; setFile(null);
    showError(''); wrap.hidden = true; resultsEl.textContent = ''; current = [];
  });

  analyzeBtn.addEventListener('click', async function () {
    showError('');
    var text = textEl.value.trim();
    if (!selectedFile && !text) {
      showError('Choose a file or paste text first. / પહેલા ફાઇલ પસંદ કરો અથવા લખાણ પેસ્ટ કરો.');
      return;
    }
    var opts;
    if (selectedFile) {
      var fd = new FormData();
      fd.append('file', selectedFile, selectedFile.name);
      opts = { method: 'POST', body: fd };
    } else {
      opts = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: text }) };
    }
    analyzeBtn.disabled = true; loading.hidden = false; wrap.hidden = true;
    try {
      var res = await fetch('/api/analyze', opts);
      var data = null;
      try { data = await res.json(); } catch (e) { /* non-JSON */ }
      if (!res.ok) {
        showError((data && data.error) || ('Request failed (' + res.status + '). / વિનંતી નિષ્ફળ.'));
        return;
      }
      render((data && data.questions) || []);
      if (data && data.truncated) showError('Only the first ' + data.maxQuestions + ' questions were analyzed. / ફક્ત પ્રથમ ' + data.maxQuestions + ' પ્રશ્નોનું વિશ્લેષણ થયું.');
    } catch (e) {
      showError('Network error. Please try again. / નેટવર્ક ભૂલ. ફરી પ્રયાસ કરો.');
    } finally {
      analyzeBtn.disabled = false; loading.hidden = true;
    }
  });

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }

  function cardText(q, i) {
    var parts = ['Q' + (i + 1) + '. ' + q.question];
    if (q.category) parts.push('[' + q.category + ']');
    if (q.candidateAnswer) parts.push('Candidate answer:\n' + q.candidateAnswer);
    parts.push('Ideal answer:\n' + q.idealAnswer);
    return parts.join('\n');
  }

  function allText() {
    return current.map(cardText).join('\n\n----------------------------------------\n\n');
  }

  async function copy(text, btn) {
    var label = btn.textContent;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        var ta = document.createElement('textarea');
        ta.value = text; document.body.appendChild(ta); ta.select();
        document.execCommand('copy'); document.body.removeChild(ta);
      }
      btn.textContent = 'Copied / કૉપિ થયું';
    } catch (e) {
      btn.textContent = 'Copy failed';
    }
    setTimeout(function () { btn.textContent = label; }, 1500);
  }

  function render(list) {
    current = list;
    resultsEl.textContent = '';
    list.forEach(function (q, i) {
      var card = el('article', 'card');
      if (q.category) card.appendChild(el('span', 'badge', q.category));
      card.appendChild(el('h2', '', 'Q' + (i + 1) + '. ' + q.question));
      if (q.candidateAnswer) {
        card.appendChild(el('h3', '', 'Candidate answer / ઉમેદવારનો જવાબ'));
        card.appendChild(el('p', 'pre', q.candidateAnswer));
      }
      card.appendChild(el('h3', '', 'Ideal answer / આદર્શ જવાબ'));
      card.appendChild(el('p', 'pre', q.idealAnswer));
      var btn = el('button', 'secondary', 'Copy / કૉપિ');
      btn.type = 'button';
      btn.addEventListener('click', function () { copy(cardText(q, i), btn); });
      card.appendChild(btn);
      resultsEl.appendChild(card);
    });
    wrap.hidden = list.length === 0;
    if (list.length) wrap.scrollIntoView({ behavior: 'smooth' });
  }

  $('copyAll').addEventListener('click', function (e) { copy(allText(), e.currentTarget); });
  $('download').addEventListener('click', function () {
    var blob = new Blob(['\uFEFF' + allText()], { type: 'text/plain;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url; a.download = 'gpsc-ae-civil-answers.txt';
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  });
  $('print').addEventListener('click', function () { window.print(); });
})();

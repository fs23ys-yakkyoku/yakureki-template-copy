/**
 * 薬歴テンプレコピー - UIロジック
 * parser.js の TemplateParser.parseTemplateHtml() を使って
 * 検索・見出し一覧・プレビュー・コピーのUIを構築する。
 */
(function () {
  'use strict';

  var STORAGE_KEY = 'yakurekiTemplateCopy.headings.v1';
  var THEME_KEY = 'yakurekiTemplateCopy.theme.v1';
  var TEMPLATE_URL = 'data/template.html';

  var state = {
    headings: [],
    selectedId: null,
    filter: '',
    expandedGroupIds: {},
    // 階層ブラウズで開いている小場面(グループのすぐ下の見出し)。
    expandedSectionIds: {},
    // 検索結果を状況(🟠DOなど)で絞り込んでいるときの、その状況の見出しid。nullなら全部。
    searchGroupFilter: null,
    view: 'tree',       // 'tree' | 'index'
    indexMode: 'drug',  // 'drug' | 'category' (viewが'index'の時のみ有効)
    drugGroups: [],
    categoryGroups: [],
    selectedDrugKey: null,
    selectedCategoryKey: null,
    // 「◯◯自動入力」機能の入力値。{ [ブロックid]: { [ラベル]: 入力値 } }
    // 見出しの選択が変わるたび、およびコピー完了後にクリアする(仕様: 入力値は
    // 次のテンプレート・次の患者に引き継がない/localStorageにも保存しない)。
    placeholderValues: {},
    placeholderColorIndex: {}
  };

  function loadFromStorage() {
    try {
      var raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return null;
      var parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return null;
      TemplateParser.applyEffectiveBlocks(parsed);
      return parsed;
    } catch (err) {
      return null;
    }
  }

  function saveToStorage(headings) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(headings));
      return true;
    } catch (err) {
      return false;
    }
  }

  var listEl = document.getElementById('headingList');
  var emptyEl = document.getElementById('emptyMessage');
  var searchInput = document.getElementById('searchInput');
  var statusEl = document.getElementById('statusMessage');
  var detailPaneEl = document.getElementById('detailPane');
  var themeToggleBtn = document.getElementById('themeToggle');
  var drugAlphabetNavEl = document.getElementById('drugAlphabetNav');
  var viewTabButtons = Array.prototype.slice.call(document.querySelectorAll('.view-tab'));
  var indexSubtabsEl = document.getElementById('indexSubtabs');
  var indexSubtabButtons = Array.prototype.slice.call(document.querySelectorAll('.index-subtab'));
  var layoutEl = document.querySelector('.layout');
  var appHeaderEl = document.querySelector('.app-header');

  // ヘッダーが常時メッセージで埋まらないよう、取り込み成功時などの通知は
  // 表示しない(コピー操作はボタン側の一時フィードバックで十分なため)。
  // 実際に確認してほしい異常(取得失敗など)の時だけヘッダーに表示する。
  function setStatus(message, kind) {
    if (kind !== 'error') {
      statusEl.textContent = '';
      statusEl.className = 'status-message';
      return;
    }
    statusEl.textContent = message;
    statusEl.className = 'status-message status-error';
  }

  function applyTheme(theme) {
    if (theme) {
      document.documentElement.setAttribute('data-theme', theme);
    } else {
      document.documentElement.removeAttribute('data-theme');
    }
  }

  (function initTheme() {
    var saved = null;
    try { saved = localStorage.getItem(THEME_KEY); } catch (err) { saved = null; }
    if (saved === 'dark' || saved === 'light') applyTheme(saved);
  })();

  themeToggleBtn.addEventListener('click', function () {
    var prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    var current = document.documentElement.getAttribute('data-theme') || (prefersDark ? 'dark' : 'light');
    var next = current === 'dark' ? 'light' : 'dark';
    applyTheme(next);
    try { localStorage.setItem(THEME_KEY, next); } catch (err) { /* ignore: theme just won't persist */ }
  });

  function escapeHtml(str) {
    return str.replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  // SOAP形式の見出しマーカー(##S##など)を色分けしたバッジ表示に変換する。
  var MARKER_CLASS_MAP = {
    '##S##': 'marker-s',
    '##O##': 'marker-o',
    '##A##': 'marker-a',
    '##EP##': 'marker-ep',
    '##OP##': 'marker-op'
  };

  // valuesByLabelを渡すと、行内の◯◯プレースホルダーを入力済み/未入力で
  // 色分けハイライトする(「◯◯自動入力」機能のリアルタイムプレビュー用)。
  // 渡さない場合(プレースホルダーを含まないブロック)は従来通りそのまま表示する。
  // ラベルごとに色分けしてマーカーを引く(欄の並び順に0,1,2,3…を割り当て)。
  function phColorClass(label) {
    return 'ph-c' + ((state.placeholderColorIndex[label] || 0) % 4);
  }

  function renderLineWithPlaceholders(line, valuesByLabel) {
    if (!valuesByLabel) return escapeHtml(line);
    return TemplateParser.buildPlaceholderSegments(line, valuesByLabel).map(function (seg) {
      if (seg.type === 'text') return escapeHtml(seg.value);
      if (seg.type === 'filled') {
        return '<span class="placeholder-filled ' + phColorClass(seg.label) + '">' + escapeHtml(seg.value) + '</span>';
      }
      // 「名前：候補／候補」のラベルは、未入力のあいだ ◯◯（名前） とだけ表示する
      var named = splitNamedLabel(seg.label);
      var raw = named ? seg.raw.replace(seg.label, named.name) : seg.raw;
      return '<span class="placeholder-empty ' + phColorClass(seg.label) + '">' + escapeHtml(raw) + '</span>';
    }).join('');
  }

  function renderBlockHtml(text, valuesByLabel) {
    return text.split('\n').map(function (line) {
      var trimmed = line.trim();
      var markerClass = MARKER_CLASS_MAP[trimmed];
      if (markerClass) {
        return '<span class="marker-badge ' + markerClass + '">' + escapeHtml(trimmed) + '</span>';
      }
      return renderLineWithPlaceholders(line, valuesByLabel);
    }).join('\n');
  }

  function toKatakana(str) {
    return str.replace(/[ぁ-ゖ]/g, function (ch) {
      return String.fromCharCode(ch.charCodeAt(0) + 0x60);
    });
  }

  function normalizeForSearch(str) {
    return toKatakana(str).toLowerCase();
  }

  // 日本語の見出しは「抗てんかん薬」のように語の区切りに空白が無い複合語が多く、
  // 先頭一致(単語の先頭からの一致)だけに絞ると「てんかん」のような語の途中の部分文字列で
  // 検索できなくなってしまう。見出し内のどこにあってもヒットするよう、単純な部分一致にする。
  function matchIndex(text, query) {
    if (!query) return -1;
    return normalizeForSearch(text).indexOf(normalizeForSearch(query));
  }

  function highlightMatch(text, query) {
    if (!query) return escapeHtml(text);
    var idx = matchIndex(text, query);
    if (idx === -1) return escapeHtml(text);
    return (
      escapeHtml(text.slice(0, idx)) +
      '<mark>' + escapeHtml(text.slice(idx, idx + query.length)) + '</mark>' +
      escapeHtml(text.slice(idx + query.length))
    );
  }

  // 見出し単体のタイトルだけでなく、上位の親見出し(パンくずリスト)も含めて
  // 検索対象にする。「てんかん」で検索したとき、自分自身のタイトルに無くても
  // 親見出しに含まれていればヒットするようにする。
  function headingSearchText(h) {
    return (h.breadcrumb || []).concat([h.title]).join(' ');
  }

  function headingMatchesQuery(h, query) {
    return normalizeForSearch(headingSearchText(h)).indexOf(normalizeForSearch(query)) !== -1;
  }

  function buildBreadcrumbHtml(ancestors, query, stripIcon) {
    return ancestors
      .map(function (t) { t = hideNoLabel(t); return highlightMatch(stripIcon ? stripIconPrefix(t) : t, query); })
      .join('<span class="breadcrumb-sep">›</span>');
  }

  var ICON_PREFIX_RE = new RegExp('^(\\p{Extended_Pictographic}\\uFE0F?)(\\s*)', 'u');

  // 薬効分類の見出しにある「No.19」のような番号は、表示のときだけ消す。
  // 並び順は元のテンプレートのまま変えない。先頭の🔵などのアイコンは残す。
  var NO_LABEL_DISPLAY_RE = new RegExp('^(\\p{Extended_Pictographic}\\uFE0F?\\s*)?No\\.\\s*\\d+\\s*', 'u');
  function hideNoLabel(title) {
    return String(title == null ? '' : title).replace(NO_LABEL_DISPLAY_RE, function (all, icon) { return icon || ''; });
  }

  // 丸い色付き絵文字は、OSによって見た目がバラつく上に古臭く見えるため、
  // 統一感のあるCSS製のドットアイコンに置き換える。それ以外の絵文字(▶等)はそのまま表示する。
  var DOT_ICON_MAP = {
    '🔴': 'red',    // 🔴
    '🟠': 'orange', // 🟠
    '🟡': 'yellow', // 🟡
    '🟢': 'green',  // 🟢
    '🔵': 'blue',   // 🔵
    '🟣': 'purple', // 🟣
    '🟤': 'brown',  // 🟤
    '⚫': 'black',       // ⚫
    '⚪': 'white'        // ⚪
  };

  function renderTitleHtml(title, query) {
    title = hideNoLabel(title);
    var m = title.match(ICON_PREFIX_RE);
    if (!m) return highlightMatch(title, query);
    var icon = m[1];
    var iconBase = icon.replace(new RegExp('\\uFE0F$'), '');
    var dotColor = DOT_ICON_MAP[iconBase];
    // ドットアイコンへの置き換え対象外の記号(▶など)は、サイズ・縦位置がズレる原因になるため
    // 特別扱いせず、通常の文字として表示する。
    if (!dotColor) return highlightMatch(title, query);
    var rest = title.slice(m[0].length);
    return '<span class="title-icon"><span class="dot dot-' + dotColor + '" aria-hidden="true"></span></span>' + highlightMatch(rest, query);
  }

  // 見出し先頭の絵文字アイコン(🟠🔵など)を取り除いたテキストを返す。
  // 検索結果一覧はパンくず+タイトルが並ぶため、絵文字バッジが多いと煩雑になる。
  // 通常のツリー表示では引き続きアイコンを表示するため、検索結果でのみ使う。
  function stripIconPrefix(title) {
    title = hideNoLabel(title);
    var m = title.match(ICON_PREFIX_RE);
    return m ? title.slice(m[0].length) : title;
  }

  // 薬剤名インデックスの五十音ジャンプ用: 先頭の文字がどの行(あ行〜わ行)に
  // 属するかを判定する。濁点・半濁点・拗音・長音は対応する清音の行にまとめる。
  var GYOU_LIST = ['あ', 'か', 'さ', 'た', 'な', 'は', 'ま', 'や', 'ら', 'わ', '他'];

  var KANA_ROW_MAP = (function () {
    var rows = {
      'あ': 'アイウエオァィゥェォヴ',
      'か': 'カキクケコガギグゲゴヵヶ',
      'さ': 'サシスセソザジズゼゾ',
      'た': 'タチツテトダヂヅデドッ',
      'な': 'ナニヌネノ',
      'は': 'ハヒフヘホバビブベボパピプペポ',
      'ま': 'マミムメモ',
      'や': 'ヤユヨャュョ',
      'ら': 'ラリルレロ',
      'わ': 'ワヲンヮ'
    };
    var map = {};
    Object.keys(rows).forEach(function (row) {
      rows[row].split('').forEach(function (ch) { map[ch] = row; });
    });
    return map;
  })();

  // 「下剤」「鉄剤」のように漢字始まりの薬効分類名は、文字コードだけでは読み(五十音)が
  // わからないため、上のKANA_ROW_MAPだけでは判定できず「他」に落ちてしまう。
  // 現状登場する漢字始まりの名前について、読みの先頭カナを手動で登録しておく
  // (前方一致で判定するため、絵文字などが後ろに付いていても問題ない)。
  // 今後データが更新され、ここに無い漢字始まりの名前が増えた場合は追記が必要。
  var KANJI_READING_PREFIXES = [
    ['下剤', 'ゲ'],
    ['外用ステロイド', 'ガ'],
    ['外服薬', 'ガ'],
    ['外用薬', 'ガ'],
    ['漢方薬', 'カ'],
    ['気管支', 'キ'],
    ['抗アレルギー薬', 'コ'],
    ['抗うつ薬', 'コ'],
    ['抗てんかん薬', 'コ'],
    ['抗菌薬', 'コ'],
    ['抗凝固薬', 'コ'],
    ['抗血小板薬', 'コ'],
    ['降圧薬', 'コ'],
    ['高尿酸血症', 'コ'],
    ['脂質異常症', 'シ'],
    ['耳鼻科用薬', 'ジ'],
    ['睡眠薬', 'ス'],
    ['鎮痛剤', 'チ'],
    ['鎮痛薬', 'チ'],
    ['注射薬', 'チ'],
    ['貼付剤', 'チ'],
    ['鉄剤', 'テ'],
    ['内服薬', 'ナ'],
    ['泌尿器科用薬', 'ヒ'],
    ['保湿剤', 'ホ'],
    ['目薬', 'メ'],
    ['利尿薬', 'リ']
  ];

  function gyouOf(name) {
    if (!name) return '他';
    var ch = toKatakana(name.charAt(0));
    if (KANA_ROW_MAP[ch]) return KANA_ROW_MAP[ch];
    for (var i = 0; i < KANJI_READING_PREFIXES.length; i++) {
      if (name.indexOf(KANJI_READING_PREFIXES[i][0]) === 0) {
        return KANA_ROW_MAP[KANJI_READING_PREFIXES[i][1]] || '他';
      }
    }
    return '他';
  }

  function findHeading(id) {
    for (var i = 0; i < state.headings.length; i++) {
      if (state.headings[i].id === id) return state.headings[i];
    }
    return null;
  }

  function buildHeadingItemEl(h, query, withBreadcrumb, skipTopCrumb) {
    var li = document.createElement('li');
    var visualLevel = h.depth || h.level;
    li.className = 'heading-item level-' + visualLevel +
      (withBreadcrumb ? ' search-result' : '') +
      (state.selectedId === h.id ? ' selected' : '');
    li.dataset.id = h.id;

    var row = document.createElement('div');
    row.className = 'heading-row';
    row.tabIndex = 0;
    row.setAttribute('role', 'button');
    row.setAttribute('aria-pressed', state.selectedId === h.id ? 'true' : 'false');
    row.dataset.action = 'select';
    var breadcrumbHtml = '';
    // 検索結果は状況(🟠DOなど)ごとにまとめて見出しを付けるため、パンくずの先頭(状況名)は省く。
    var crumbs = (h.breadcrumb || []).slice(skipTopCrumb ? 1 : 0);
    if (withBreadcrumb && crumbs.length) {
      breadcrumbHtml = '<span class="heading-breadcrumb">' + buildBreadcrumbHtml(crumbs, query, true) + '</span>';
    }
    // 検索結果一覧では絵文字アイコン(🟠🔵など)を出さず、見出し本文をそのまま大きく太字で見せる。
    var titleHtml = withBreadcrumb
      ? highlightMatch(stripIconPrefix(h.title), query)
      : renderTitleHtml(h.title, query);
    row.innerHTML =
      breadcrumbHtml +
      '<span class="heading-title">' + titleHtml + '</span>';
    li.appendChild(row);

    return li;
  }

  // 「◯◯自動入力」機能: 選択中の見出し配下の全ブロックに含まれるラベル
  // (薬剤名/副作用/治療薬/薬効/その他)ごとに、入力欄を1つずつ作る。
  // 複数ブロックを同時表示する場合も入力欄は共通で、入力すると全ブロックの
  // プレビューをその場で置換・ハイライト更新する。
  // 薬剤名欄は、祖先にレベル4見出し(薬品名見出し)があれば、そのタイトルから初期値または
  // 候補チップ(括弧内が列挙されている場合)を補う。
  var PLACEHOLDER_INPUT_PLACEHOLDER_TEXT = {
    '副作用': '例: むくみ・ふらつき',
    '薬剤名': '薬剤名を入力'
  };

  // 詳細パネル内の各ブロックのプレビューを、現在の入力値で描き直す。
  function refreshPreviews() {
    var h = state.selectedId ? findHeading(state.selectedId) : null;
    var blocks = (h && h.effectiveBlocks) || [];
    var pres = detailPaneEl.querySelectorAll('.preview-text[data-block-index]');
    for (var i = 0; i < pres.length; i++) {
      var b = blocks[Number(pres[i].dataset.blockIndex)];
      if (b) pres[i].innerHTML = renderBlockHtml(b.block, blockValuesFor(b));
    }
    updateCopyButtons();
  }

  // ◯◯を含むブロックだけ、共通の入力値を使って置換・ハイライトする。
  function blockValuesFor(block) {
    return TemplateParser.extractPlaceholders(block.block).length > 0 ? state.placeholderValues : undefined;
  }

  var PLACEHOLDER_LABEL_EMOJI = {
    '薬剤名': '💊',
    '治療薬': '💊',
    '薬効': '💡',
    '副作用': '⚡'
  };
  var PILL_ICON_SVG ='<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><g transform="rotate(-45 12 12)"><rect x="3" y="8" width="18" height="8" rx="4" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M12 8v8" stroke="currentColor" stroke-width="1.8"/><path d="M3 12a4 4 0 0 1 4-4h5v8H7a4 4 0 0 1-4-4z" fill="currentColor"/></g></svg>';

  function clearField(label, input) {
    state.placeholderValues[label] = '';
    input.value = '';
    refreshPreviews();
  }

  // Escキー: 入力欄にフォーカスがあればその欄だけ、それ以外なら全ての入力欄をクリアする。
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape') return;
    var inputs = detailPaneEl.querySelectorAll('.placeholder-input');
    if (!inputs.length) return;
    var focused = e.target && e.target.classList && e.target.classList.contains('placeholder-input') ? e.target : null;
    for (var i = 0; i < inputs.length; i++) {
      if (focused && inputs[i] !== focused) continue;
      clearField(inputs[i].getAttribute('data-label'), inputs[i]);
    }
  });
  // ◯◯（患者の言葉：文A／文B）のように「名前：候補／候補」と書いたときは、
  // 「：」より前を入力欄の名前として表示し、後ろを候補にする。
  // 候補の中に「：」があるもの（OD錠：〜／粉薬：〜 など）は、従来どおりラベル全体を候補に分ける。
  function splitNamedLabel(label) {
    var i = label.indexOf('：');
    if (i <= 0) return null;
    var name = label.slice(0, i).trim();
    var rest = label.slice(i + 1);
    if (/[／\/]/.test(name) || rest.indexOf('：') >= 0) return null;
    var parts = rest.split(/[／\/]/).map(function (s) { return s.trim(); }).filter(Boolean);
    return parts.length >= 2 ? { name: name, candidates: parts } : null;
  }
  function splitSlashCandidates(label) {
    var named = splitNamedLabel(label);
    if (named) return named.candidates;
    var parts = label.split(/[／\/]/).map(function (s) { return s.trim(); }).filter(Boolean);
    return parts.length >= 2 ? parts : [];
  }
  // この名前のラベルの候補を押すと、ほかの候補も同じ順番のものが選ばれる
  var LINKED_CHOICE_RE = /^薬剤名：/;
  function displayLabel(label) {
    var named = splitNamedLabel(label);
    return named ? named.name : label;
  }
  // 薬の候補表(js/drug-candidates.js)。読み込めていなければ候補表なしで動く。
  var DRUG_TABLE = (typeof DrugCandidates !== 'undefined' && DrugCandidates.table) || null;
  var DRUG_CLASSES = (typeof DrugCandidates !== 'undefined' && DrugCandidates.classes) || [];
  // 「薬剤名」と同じく、見出しから薬の候補を出すラベル
  var DRUG_NAME_LABELS = ['薬剤名', '処方薬'];
  // 薬の系統名ラベル(「PPI・レバミピド等」など)の候補がこれより多いときは、ボタンを並べず分類メニューだけにする
  var MAX_LABEL_DRUG_CHIPS = 20;

  function uniqueList(list) {
    var seen = {};
    return list.filter(function (v) {
      if (!v || seen[v]) return false;
      seen[v] = true;
      return true;
    });
  }

  function buildPlaceholderInputsEl(blocks) {
    var values = state.placeholderValues;
    var labels = [];
    var candidatesByLabel = {};
    var drugPickerLabels = {};
    var initialDrugName = '';
    var l4Parsed = false;
    var drugNameCandidates = [];
    blocks.forEach(function (block) {
      TemplateParser.extractPlaceholders(block.block).forEach(function (label) {
        if (labels.indexOf(label) === -1) labels.push(label);
      });
      var owner = findHeading(block.id);
      var ancestorL4 = owner && TemplateParser.findAncestorByLevel(owner, 4);
      if (ancestorL4) {
        var parsed = TemplateParser.parseDrugHeadingTitle(ancestorL4.title);
        if (!l4Parsed) {
          initialDrugName = parsed.name || '';
          l4Parsed = true;
        }
        drugNameCandidates = drugNameCandidates.concat(parsed.candidates || []);
      }
      // 見出し(薬効分類・系統名・括弧内の薬名)から、候補表の薬を補う
      if (owner && DRUG_TABLE) {
        drugNameCandidates = drugNameCandidates.concat(TemplateParser.resolveDrugCandidates(owner, DRUG_TABLE));
      }
    });
    drugNameCandidates = uniqueList(drugNameCandidates);
    labels.forEach(function (label) {
      if (DRUG_NAME_LABELS.indexOf(label) !== -1) {
        candidatesByLabel[label] = drugNameCandidates;
        drugPickerLabels[label] = true;
        return;
      }
      if (splitSlashCandidates(label).length || !DRUG_TABLE) return;
      var fromLabel = TemplateParser.drugCandidatesForLabel(label, DRUG_TABLE);
      if (fromLabel.length) {
        candidatesByLabel[label] = fromLabel.length <= MAX_LABEL_DRUG_CHIPS ? fromLabel : [];
        drugPickerLabels[label] = true;
      }
    });
    if (values['薬剤名'] === undefined && labels.indexOf('薬剤名') !== -1) {
      values['薬剤名'] = initialDrugName;
    }
    var wrap = document.createElement('div');
    wrap.className = 'placeholder-inputs';

    var title = document.createElement('div');
    title.className = 'placeholder-title';
    title.innerHTML = '<span aria-hidden="true">🪄</span><span>◯◯ を置換</span>';
    wrap.appendChild(title);

    state.placeholderColorIndex = {};
    labels.forEach(function (label, idx) { state.placeholderColorIndex[label] = idx; });

    // 「薬剤名：A／B」の候補を押したら、同じ定型文の「／」候補で数が同じものも、同じ順番の候補を入れる。
    // 例: 薬剤名でセレコキシブ(2番目)を押すと、回数と間隔も2番目の「1日2回を上限とし…」になる。
    var inputsByLabel = {};
    function linkedChoice(sourceLabel, index, count) {
      labels.forEach(function (other) {
        if (other === sourceLabel || candidatesByLabel[other]) return;
        var list = splitSlashCandidates(other);
        if (list.length !== count) return;
        values[other] = list[index];
        if (inputsByLabel[other]) inputsByLabel[other].value = list[index];
      });
    }

    labels.forEach(function (label) {
      if (values[label] === undefined) values[label] = '';
      // 候補: 薬剤名は見出しから、それ以外は ◯◯（造影CT／手術）のように「／」区切りなら選択肢として出す。
      var candidates = candidatesByLabel[label] || splitSlashCandidates(label);

      var field = document.createElement('div');
      field.className = 'placeholder-field ' + phColorClass(label);
      field.setAttribute('data-label', label);

      var labelWrap = document.createElement('div');
      labelWrap.className = 'placeholder-label-wrap';
      var emojiEl = document.createElement('span');
      emojiEl.className = 'placeholder-emoji';
      emojiEl.setAttribute('aria-hidden', 'true');
      emojiEl.textContent = PLACEHOLDER_LABEL_EMOJI[label] || '✏️';
      labelWrap.appendChild(emojiEl);
      var labelEl = document.createElement('label');
      labelEl.className = 'placeholder-label';
      labelEl.textContent = displayLabel(label);
      labelEl.setAttribute('data-label', label);
      labelWrap.appendChild(labelEl);
      field.appendChild(labelWrap);

      var withPicker = !!drugPickerLabels[label] && DRUG_CLASSES.length > 0;
      // 候補が文章(「。」を含む)だけのときは、文字を打ち込まず候補から選ぶだけにする(入力欄を出さない)。
      // 例: Do 体調変化ないの「患者の言葉」。
      var selectOnly = candidates.length > 0 && !withPicker
        && candidates.some(function (c) { return c.indexOf('。') !== -1; });

      var input = document.createElement('input');
      input.type = 'text';
      input.className = 'placeholder-input';
      input.setAttribute('data-label', label);
      input.placeholder = PLACEHOLDER_INPUT_PLACEHOLDER_TEXT[label] || '内容を入力';
      input.value = values[label];
      inputsByLabel[label] = input;
      input.addEventListener('input', function () {
        values[label] = input.value;
        refreshPreviews();
      });

      var clearBtn = document.createElement('button');
      clearBtn.type = 'button';
      clearBtn.className = 'placeholder-clear';
      clearBtn.setAttribute('aria-label', displayLabel(label) + 'をクリア');
      clearBtn.title = 'クリア (Esc)';
      clearBtn.textContent = '\u2716';
      clearBtn.addEventListener('click', function () {
        clearField(label, input);
        input.focus();
      });

      var inputWrap = document.createElement('div');
      inputWrap.className = 'placeholder-input-wrap';
      // 選ぶだけの欄: 入力欄の代わりに、選んだ番号を表示する(×で選び直せる)
      var selectedNoteEl = null;
      var chipEls = [];
      // copied: 候補を押してすぐコピーできたとき true(「コピーしました」と出す)
      var markSelected = function (copied) {
        if (!selectOnly) return;
        chipEls.forEach(function (ch) {
          var on = ch.getAttribute('data-value') === values[label];
          ch.classList.toggle('is-selected', on);
          ch.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
        if (selectedNoteEl) {
          var idx = candidates.indexOf(values[label]);
          selectedNoteEl.textContent = idx < 0 ? '下の候補から選ぶ'
            : (copied === true ? (idx + 1) + ' を選んでコピーしました ✅' : (idx + 1) + ' を選択中');
          selectedNoteEl.classList.toggle('is-empty', idx < 0);
          selectedNoteEl.classList.toggle('is-copied', idx >= 0 && copied === true);
          clearBtn.hidden = idx < 0;
        }
      };
      if (selectOnly) {
        field.classList.add('placeholder-field-select');
        selectedNoteEl = document.createElement('span');
        selectedNoteEl.className = 'placeholder-selected-note';
        inputWrap.appendChild(selectedNoteEl);
        clearBtn.addEventListener('click', function () { markSelected(); });
      } else {
        inputWrap.appendChild(input);
      }
      inputWrap.appendChild(clearBtn);
      field.appendChild(inputWrap);

      wrap.appendChild(field);

      if (candidates.length > 0 || withPicker) {
        var row = document.createElement('div');
        row.className = 'placeholder-candidates';
        var rowLabel = document.createElement('span');
        rowLabel.className = 'placeholder-candidates-label';
        // 選ぶだけの欄しかない定型文は、候補を押すとすぐコピーされることを書いておく。
        rowLabel.textContent = (selectOnly && labels.length === 1) ? '🏷️ 候補（押すとコピー）:' : '🏷️ 候補:';
        row.appendChild(rowLabel);
        var chipsEl = document.createElement('span');
        chipsEl.className = 'placeholder-chips';
        row.appendChild(chipsEl);

        var renderChips = function (list) {
          chipsEl.innerHTML = '';
          chipEls = [];
          // 候補が文章(「。」を含む)のときは、見分けやすいようにボタンに番号を付ける。
          // 番号は表示だけで、薬歴に入る文には含めない。
          var numbered = list.some(function (c) { return c.indexOf('。') !== -1; });
          list.forEach(function (c, idx) {
            var chip = document.createElement('button');
            chip.type = 'button';
            chip.className = 'placeholder-chip';
            if (numbered) {
              chip.classList.add('placeholder-chip-numbered');
              var num = document.createElement('span');
              num.className = 'placeholder-chip-num';
              num.setAttribute('aria-hidden', 'true');
              num.textContent = String(idx + 1);
              chip.appendChild(num);
              chip.appendChild(document.createTextNode(c));
            } else {
              chip.textContent = c;
            }
            chip.setAttribute('data-value', c);
            chipEls.push(chip);
            chip.addEventListener('click', function () {
              input.value = c;
              values[label] = c;
              markSelected();
              if (list === candidates && LINKED_CHOICE_RE.test(label)) {
                linkedChoice(label, list.indexOf(c), list.length);
              }
              refreshPreviews();
              if (selectOnly) {
                var copies = autoCopyAfterSelect(label);
                if (copies.length) {
                  Promise.all(copies).then(function (results) {
                    if (values[label] !== c) return; // コピー中に別の候補を押したとき
                    if (results.every(Boolean)) markSelected(true);
                  });
                }
              }
            });
            chipsEl.appendChild(chip);
          });
          markSelected();
        };
        renderChips(candidates);

        // 「薬効分類から選ぶ」: 見出しから候補が決まらないとき(▶ 内服薬など)や、
        // ほかの分類の薬を入れたいときに、分類を選ぶとその薬の候補ボタンに切り替わる。
        if (withPicker) {
          var select = document.createElement('select');
          select.className = 'placeholder-class-select';
          select.setAttribute('aria-label', label + 'の候補を薬効分類から選ぶ');
          var first = document.createElement('option');
          first.value = '';
          first.textContent = candidates.length ? '別の薬効分類から選ぶ…' : '薬効分類から選ぶ…';
          select.appendChild(first);
          DRUG_CLASSES.forEach(function (cls) {
            var opt = document.createElement('option');
            opt.value = cls;
            opt.textContent = cls;
            select.appendChild(opt);
          });
          select.addEventListener('change', function () {
            renderChips(select.value ? TemplateParser.drugsOfClass(select.value, DRUG_TABLE) : candidates);
          });
          row.appendChild(select);
        }
        wrap.appendChild(row);
      }
    });

    return wrap;
  }
  // 選択中の見出しの内容(##S##〜##OP##ブロック)を右側の詳細パネルに描画する。
  function renderDetailPane() {
    detailPaneEl.innerHTML = '';

    var h = state.selectedId ? findHeading(state.selectedId) : null;
    if (!h) {
      var empty = document.createElement('p');
      empty.className = 'detail-empty';
      empty.textContent = '左の一覧から見出しを選択すると、ここに内容が表示されます。';
      detailPaneEl.appendChild(empty);
      return;
    }

    var header = document.createElement('div');
    header.className = 'detail-header';
    var query = state.filter.trim();
    var breadcrumbHtml = '';
    if (h.breadcrumb && h.breadcrumb.length) {
      breadcrumbHtml = '<div class="detail-breadcrumb">' + buildBreadcrumbHtml(h.breadcrumb, query) + '</div>';
    }
    // スマホで定型文を画面いっぱいに表示しているときに、一覧へ戻るボタン(パソコンでは表示しない)。
    var backBar = document.createElement('div');
    backBar.className = 'detail-back-bar';
    backBar.innerHTML = '<button type="button" class="detail-back-btn" data-action="back-to-list">← 一覧に戻る</button>';
    detailPaneEl.appendChild(backBar);

    header.innerHTML =
      breadcrumbHtml +
      '<div class="detail-header-main">' +
      '<span class="detail-title">' + renderTitleHtml(h.title, query) + '</span>' +
      '</div>';
    detailPaneEl.appendChild(header);

    // 状況(🟠副作用ありなど)の見出しそのものの本文は、【使い方】【振り分けルール】の説明。
    // 薬歴に貼るものではないので、◯◯の欄やコピーボタンを出さず、読むための表示にする。
    if (isUsageNoteHeading(h)) {
      detailPaneEl.appendChild(buildUsageNoteEl(h.block));
      return;
    }

    var blocks = h.effectiveBlocks || [];
    var isOwn = blocks.length === 1 && blocks[0].id === h.id;

    if (blocks.length > 0 && !isOwn) {
      var hint = document.createElement('p');
      hint.className = 'preview-hint';
      if (blocks.length === 1) {
        hint.textContent = 'この見出し自体には本文が無いため、「' + hideNoLabel(blocks[0].title) + '」の内容を表示しています。';
      } else {
        hint.textContent = 'この見出し自体には本文が無いため、配下にある' + blocks.length + '件('
          + blocks.map(function (b) { return '「' + hideNoLabel(b.title) + '」'; }).join('・') + ')をそれぞれ分けて表示しています。';
      }
      detailPaneEl.appendChild(hint);
    }

    if (blocks.length === 0) {
      var emptyPre = document.createElement('pre');
      emptyPre.className = 'preview-text';
      emptyPre.textContent = h.tooManyToAggregate
        ? '(この見出しの配下には項目が多数あるため、まとめて表示できません。一覧から個別の項目を選択してください。)'
        : '(この見出しにはコピー対象の本文がありません)';
      detailPaneEl.appendChild(emptyPre);
      return;
    }

    // 定型文が1つのときは、コピーボタンを◯◯の欄より上に置く(パソコンでは右の欄の上に固定)。
    // 配下の定型文をまとめて表示するときは、今までどおり各定型文の上に置く。
    if (blocks.length === 1) {
      var bar = buildCopyRowEl(0);
      bar.classList.add('detail-copy-bar');
      detailPaneEl.appendChild(bar);
    }

    var phBlocks = blocks.filter(function (b) { return TemplateParser.extractPlaceholders(b.block).length > 0; });
    if (phBlocks.length > 0) detailPaneEl.appendChild(buildPlaceholderInputsEl(phBlocks));

    blocks.forEach(function (b, i) {
      var blockWrap = document.createElement('div');
      blockWrap.className = 'preview-block';

      if (blocks.length > 1) {
        var blockTitle = document.createElement('p');
        blockTitle.className = 'preview-block-title';
        blockTitle.textContent = hideNoLabel(b.title);
        blockWrap.appendChild(blockTitle);
      }

      var pre = document.createElement('pre');
      pre.dataset.blockIndex = String(i);

      if (blocks.length > 1) blockWrap.appendChild(buildCopyRowEl(i));

      pre.className = 'preview-text';
      pre.innerHTML = renderBlockHtml(b.block, blockValuesFor(b));
      blockWrap.appendChild(pre);

      detailPaneEl.appendChild(blockWrap);
    });
    updateCopyButtons();
  }

  // コピーボタンの行: [コピー] [このままコピー(未入力があるときだけ)] (未入力の欄の名前)
  function buildCopyRowEl(blockIndex) {
    var row = document.createElement('div');
    row.className = 'copy-row';
    row.dataset.blockIndex = String(blockIndex);

    var copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'copy-btn';
    copyBtn.dataset.action = 'copy';
    copyBtn.dataset.blockIndex = String(blockIndex);
    copyBtn.textContent = 'コピー';
    row.appendChild(copyBtn);

    var anywayBtn = document.createElement('button');
    anywayBtn.type = 'button';
    anywayBtn.className = 'copy-anyway-btn';
    anywayBtn.dataset.action = 'copy-anyway';
    anywayBtn.dataset.blockIndex = String(blockIndex);
    anywayBtn.textContent = 'このままコピー';
    anywayBtn.hidden = true;
    row.appendChild(anywayBtn);

    var note = document.createElement('span');
    note.className = 'copy-pending-note';
    row.appendChild(note);
    return row;
  }

  // ブロックの中で、まだ入れていない◯◯の名前(重複なし・出てくる順)。
  function unfilledLabelsOf(block) {
    var seen = {};
    var out = [];
    TemplateParser.buildPlaceholderSegments(block.block, state.placeholderValues).forEach(function (seg) {
      if (seg.type !== 'empty' || seen[seg.label]) return;
      seen[seg.label] = true;
      out.push(seg.label);
    });
    return out;
  }

  // コピーボタンの表示を、今の入力に合わせる。
  // 未入力があれば「未入力 あとN」と出し、「このままコピー」と未入力の欄の名前を出す。
  function updateCopyButtons() {
    var h = state.selectedId ? findHeading(state.selectedId) : null;
    var blocks = (h && h.effectiveBlocks) || [];
    var missingAll = {};
    var rows = detailPaneEl.querySelectorAll('.copy-row');
    for (var i = 0; i < rows.length; i++) {
      var b = blocks[Number(rows[i].dataset.blockIndex)];
      if (!b) continue;
      var missing = unfilledLabelsOf(b);
      missing.forEach(function (l) { missingAll[l] = true; });
      var btn = rows[i].querySelector('.copy-btn');
      if (!btn._copyFeedbackTimer) {
        btn.textContent = missing.length ? '未入力 あと' + missing.length : 'コピー';
        btn.classList.toggle('copy-btn-pending', missing.length > 0);
        btn.title = missing.length ? '押すと、まだ入れていない欄に移動します' : '';
      }
      rows[i].querySelector('.copy-anyway-btn').hidden = missing.length === 0;
      rows[i].querySelector('.copy-pending-note').textContent = missing.length
        ? '（' + missing.map(displayLabel).join('・') + '）'
        : '';
    }
    // 入れ終わった欄の「未入力」の色を消す
    var marked = detailPaneEl.querySelectorAll('.placeholder-field.is-missing');
    for (var j = 0; j < marked.length; j++) {
      if (!missingAll[marked[j].getAttribute('data-label')]) marked[j].classList.remove('is-missing');
    }
  }

  // 未入力の欄に色を付け、最初の欄まで移動して入力できるようにする。
  function goToMissingFields(labels) {
    var fields = detailPaneEl.querySelectorAll('.placeholder-field[data-label]');
    var first = null;
    for (var i = 0; i < fields.length; i++) {
      if (labels.indexOf(fields[i].getAttribute('data-label')) === -1) continue;
      fields[i].classList.remove('is-missing');
      void fields[i].offsetWidth; // 色の点滅をもう一度出すため
      fields[i].classList.add('is-missing');
      if (!first) first = fields[i];
    }
    if (!first) return;
    first.scrollIntoView({ block: 'center', behavior: 'smooth' });
    var focusEl = first.querySelector('.placeholder-input:not([hidden])');
    if (!focusEl || !focusEl.isConnected || first.classList.contains('placeholder-field-select')) {
      var next = first.nextElementSibling;
      focusEl = next && next.classList.contains('placeholder-candidates') ? next.querySelector('.placeholder-chip') : null;
    }
    if (focusEl) focusEl.focus({ preventScroll: true });
  }

  // H1見出しを区切りとして、以降(次のH1が現れるまで)の見出しをその配下として
  // グルーピングする。検索していないときのアコーディオン表示に使う。
  function computeGroups(headings) {
    var groups = [];
    var current = null;
    headings.forEach(function (h) {
      if (h.level === 1 && h.title.trim() === '') {
        return; // タイトルが空のH1(書式だけ残った空行など)はグループ区切りとして扱わず無視する
      }
      if (h.level === 1) {
        current = { heading: h, items: [] };
        groups.push(current);
      } else if (current) {
        current.items.push(h);
      } else {
        if (!groups.length) groups.push({ heading: null, items: [] });
        groups[0].items.push(h);
      }
    });
    return groups;
  }

  // 薬品名インデックス・薬効分類インデックスは、対象となる見出しレベルや
  // 名前のクレンジング方法が違うだけで、UI(五十音一覧→候補一覧)の構造は共通のため、
  // 表示に必要な情報をこのオブジェクトにまとめて使い回す。
  function getIndexConfig() {
    if (state.indexMode === 'category') {
      return {
        groups: state.categoryGroups,
        selectedKey: state.selectedCategoryKey,
        selectAction: 'select-category',
        backAction: 'back-to-category-list',
        emptyNoneText: 'この文書からは、個別の薬品名を持たない薬効分類が見つかりませんでした。',
        noMatchText: function (q) { return '「' + q + '」に一致する薬効分類が見つかりません。'; },
        candidateNoneText: 'この薬効分類の候補が見つかりませんでした。'
      };
    }
    return {
      groups: state.drugGroups,
      selectedKey: state.selectedDrugKey,
      selectAction: 'select-drug',
      backAction: 'back-to-drug-list',
      emptyNoneText: 'この文書からは薬品名(見出しレベル4)が見つかりませんでした。',
      noMatchText: function (q) { return '「' + q + '」に一致する薬品名が見つかりません。'; },
      candidateNoneText: 'この薬品名の候補が見つかりませんでした。'
    };
  }

  function render() {
    if (state.view === 'index') {
      drugAlphabetNavEl.hidden = !!getIndexConfig().selectedKey;
      renderIndexView();
      return;
    }
    drugAlphabetNavEl.hidden = true;
    renderTreeView();
  }

  function renderTreeView() {
    var query = state.filter.trim();

    listEl.innerHTML = '';

    if (state.headings.length === 0) {
      emptyEl.textContent = 'まだテンプレートが取り込まれていません。上の「更新」からHTMLファイルを取り込んでください。';
      return;
    }

    if (query) {
      renderSearchResults(query);
      return;
    }

    emptyEl.textContent = '';
    var groups = computeGroups(state.headings);
    var groupFrag = document.createDocumentFragment();

    groups.forEach(function (g) {
      if (!g.heading) {
        g.items.forEach(function (h) { groupFrag.appendChild(buildHeadingItemEl(h, '')); });
        return;
      }

      var isExpanded = !!state.expandedGroupIds[g.heading.id];

      var card = document.createElement('li');
      card.className = 'group-card' + (isExpanded ? ' expanded' : '');
      card.dataset.groupId = g.heading.id;

      var header = document.createElement('div');
      header.className = 'group-card-header';
      header.tabIndex = 0;
      header.setAttribute('role', 'button');
      header.setAttribute('aria-expanded', isExpanded ? 'true' : 'false');
      header.dataset.action = 'toggle-group';
      header.innerHTML =
        '<span class="chevron" aria-hidden="true"><svg viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M9 6l8 6-8 6V6z"/></svg></span>' +
        '<span class="heading-title">' + renderTitleHtml(g.heading.title, '') + '</span>';
      card.appendChild(header);

      if (isExpanded) {
        var body = document.createElement('ul');
        body.className = 'group-body';
        if (isUsageNoteHeading(g.heading)) body.appendChild(buildUsageNoteItemEl(g.heading));
        appendGroupItems(body, g.items);
        card.appendChild(body);
      }

      groupFrag.appendChild(card);
    });

    listEl.appendChild(groupFrag);
  }

  // グループ(🟠DOなど)を開いたときの中身。グループのすぐ下の見出し(小場面: 体調・症状・数字安定、
  // 🛡️副作用なし など)のうち、配下に見出しがあるものは折りたたんだ行にして、押すと中が開く。
  // 配下に見出しが無い小場面(それ自体が定型文)は、今までどおり選べる行のまま。
  function appendGroupItems(body, items) {
    var sectionOpen = true;
    for (var k = 0; k < items.length; k++) {
      var h = items[k];
      if (h.depth <= 2) {
        var templateCount = 0;
        var hasChildren = false;
        for (var j = k + 1; j < items.length && items[j].depth > h.depth; j++) {
          hasChildren = true;
          if (items[j].block) templateCount++;
        }
        if (hasChildren) {
          sectionOpen = !!state.expandedSectionIds[h.id];
          body.appendChild(buildSectionItemEl(h, sectionOpen, templateCount));
          continue;
        }
        sectionOpen = true;
        body.appendChild(buildHeadingItemEl(h, ''));
        continue;
      }
      if (!sectionOpen) continue;
      body.appendChild(buildHeadingItemEl(h, ''));
    }
  }

  // 状況(H1見出し)そのものに本文(【使い方】【振り分けルール】)があるか
  function isUsageNoteHeading(h) {
    return !!(h && h.level === 1 && h.block && String(h.block).trim());
  }

  // 状況を開いたとき、いちばん上に出す「📘 使い方（振り分けルール）」の行。押すと右の欄に説明が出る。
  function buildUsageNoteItemEl(h, inSearch) {
    var li = document.createElement('li');
    var selected = state.selectedId === h.id;
    li.className = 'heading-item level-2 usage-note-item' + (inSearch ? ' search-result' : '') + (selected ? ' selected' : '');
    li.dataset.id = h.id;
    var row = document.createElement('div');
    row.className = 'heading-row usage-note-row';
    row.tabIndex = 0;
    row.setAttribute('role', 'button');
    row.setAttribute('aria-pressed', selected ? 'true' : 'false');
    row.dataset.action = 'select';
    row.innerHTML =
      '<span class="usage-note-icon" aria-hidden="true">📘</span>' +
      '<span class="heading-title">使い方（振り分けルール）</span>';
    li.appendChild(row);
    return li;
  }

  // 【使い方】の説明を、行ごとに読みやすく表示する。行頭の【〜】は見出しとして色を付ける。
  function buildUsageNoteEl(text) {
    var wrap = document.createElement('div');
    wrap.className = 'usage-note';
    var lead = document.createElement('p');
    lead.className = 'usage-note-lead';
    lead.textContent = '📘 この状況の使い方と振り分けルールです（薬歴に貼るものではありません）。';
    wrap.appendChild(lead);
    String(text).split(/\r?\n/).forEach(function (line) {
      line = line.replace(/\s+$/, '');
      if (!line.trim()) return;
      var p = document.createElement('p');
      p.className = 'usage-note-line';
      var m = /^\s*(【[^】]+】)(.*)$/.exec(line);
      if (m) {
        var tag = document.createElement('span');
        tag.className = 'usage-note-tag';
        tag.textContent = m[1];
        p.appendChild(tag);
        if (m[2].trim()) {
          p.appendChild(document.createTextNode(m[2].trim()));
        } else {
          p.classList.add('usage-note-heading');
        }
      } else {
        p.textContent = line.trim();
      }
      wrap.appendChild(p);
    });
    return wrap;
  }

  function buildSectionItemEl(h, isOpen, templateCount) {
    var li = document.createElement('li');
    li.className = 'heading-item level-' + (h.depth || h.level) + ' section-item' + (isOpen ? ' expanded' : '');
    li.dataset.sectionId = h.id;
    var row = document.createElement('div');
    row.className = 'heading-row section-row';
    row.tabIndex = 0;
    row.setAttribute('role', 'button');
    row.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
    row.dataset.action = 'toggle-section';
    row.innerHTML =
      '<span class="chevron" aria-hidden="true"><svg viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M9 6l8 6-8 6V6z"/></svg></span>' +
      '<span class="heading-title">' + renderTitleHtml(h.title, '') + '</span>' +
      '<span class="section-count">' + templateCount + '件</span>';
    li.appendChild(row);
    return li;
  }

  // 検索結果: 本文(定型文)がある見出しだけを出し、状況(🟠DOなど)ごとにまとめて件数を付ける。
  // 本文の無い見出し(分類だけの行)は、配下の定型文が結果に出ているので重ねて出さない。
  // 状況が2つ以上にまたがるときは、上に状況で絞り込むボタンを並べる。
  // 同じ状況の中では、見出しそのものに検索語を含むものを先に、上の階層の名前だけで一致したものを後に並べる。
  function renderSearchResults(query) {
    var q = normalizeForSearch(query);
    var groups = [];
    var groupById = {};
    state.headings.forEach(function (h) {
      if (!h.block || !headingMatchesQuery(h, query)) return;
      var top = (h.ancestors && h.ancestors.length) ? h.ancestors[0] : { id: h.id, title: h.title };
      var g = groupById[top.id];
      if (!g) {
        g = { id: top.id, title: top.title, titleHits: [], crumbHits: [], notes: [] };
        groupById[top.id] = g;
        groups.push(g);
      }
      // 状況の見出しそのものの本文(【使い方】の説明)は定型文ではないので、その状況の最後に出す。
      if (h.id === top.id) g.notes.push(h);
      else if (normalizeForSearch(h.title).indexOf(q) !== -1) g.titleHits.push(h);
      else g.crumbHits.push(h);
    });

    if (groups.length === 0) {
      emptyEl.textContent = '「' + query + '」に一致する定型文が見つかりません。';
      return;
    }
    emptyEl.textContent = '';

    if (state.searchGroupFilter && !groupById[state.searchGroupFilter]) state.searchGroupFilter = null;
    var total = 0;
    groups.forEach(function (g) { g.count = g.titleHits.length + g.crumbHits.length + g.notes.length; total += g.count; });

    var frag = document.createDocumentFragment();
    if (groups.length > 1) {
      var barLi = document.createElement('li');
      barLi.className = 'search-filter-bar';
      var chips = [{ id: '', label: 'すべて', count: total }].concat(groups.map(function (g) {
        return { id: g.id, label: stripIconPrefix(g.title), count: g.count };
      }));
      barLi.innerHTML = chips.map(function (c) {
        var active = (state.searchGroupFilter || '') === c.id;
        return '<button type="button" class="search-filter-chip' + (active ? ' is-active' : '') + '"' +
          ' data-action="search-filter" data-group-id="' + escapeHtml(c.id) + '" aria-pressed="' + (active ? 'true' : 'false') + '">' +
          escapeHtml(c.label) + '<span class="search-filter-count">' + c.count + '</span></button>';
      }).join('');
      frag.appendChild(barLi);
    }

    groups.forEach(function (g) {
      if (state.searchGroupFilter && state.searchGroupFilter !== g.id) return;
      var labelLi = document.createElement('li');
      labelLi.className = 'search-group-label';
      labelLi.innerHTML = '<span class="search-group-title">' + renderTitleHtml(g.title, '') + '</span>' +
        '<span class="search-group-count">' + g.count + '件</span>';
      frag.appendChild(labelLi);
      g.titleHits.concat(g.crumbHits, g.notes).forEach(function (h) {
        // 状況そのものの【使い方】は、一覧と同じ「📘 使い方（振り分けルール）」の行で出す
        frag.appendChild(isUsageNoteHeading(h) ? buildUsageNoteItemEl(h, true) : buildHeadingItemEl(h, query, true, true));
      });
    });
    listEl.appendChild(frag);
  }

  // インデックス(薬品名/薬効分類 共通): 名前一覧(五十音別)、または
  // 選択中の名前に紐づく候補一覧を描画する。
  function renderIndexView() {
    listEl.innerHTML = '';
    var config = getIndexConfig();

    if (state.headings.length === 0) {
      emptyEl.textContent = 'まだテンプレートが取り込まれていません。上の「更新」からHTMLファイルを取り込んでください。';
      drugAlphabetNavEl.innerHTML = '';
      return;
    }

    if (config.selectedKey) {
      renderIndexCandidates(config);
      return;
    }

    var query = state.filter.trim();
    var groups = config.groups.filter(function (g) {
      return !query || normalizeForSearch(g.name).indexOf(normalizeForSearch(query)) !== -1;
    });

    if (config.groups.length === 0) {
      emptyEl.textContent = config.emptyNoneText;
      renderDrugAlphabetNav([]);
      return;
    }
    if (groups.length === 0) {
      emptyEl.textContent = config.noMatchText(query);
      renderDrugAlphabetNav([]);
      return;
    }
    emptyEl.textContent = '';

    var byGyou = {};
    groups.forEach(function (g) {
      var gy = gyouOf(g.name);
      if (!byGyou[gy]) byGyou[gy] = [];
      byGyou[gy].push(g);
    });

    renderDrugAlphabetNav(GYOU_LIST.filter(function (gy) { return byGyou[gy] && byGyou[gy].length; }));

    var frag = document.createDocumentFragment();
    GYOU_LIST.forEach(function (gy) {
      if (!byGyou[gy] || !byGyou[gy].length) return;

      var labelLi = document.createElement('li');
      labelLi.className = 'drug-gyou-label';
      labelLi.id = 'drugGyou-' + gy;
      labelLi.textContent = gy === '他' ? '英数字・その他' : gy + '行';
      frag.appendChild(labelLi);

      byGyou[gy].forEach(function (g) {
        var li = document.createElement('li');
        li.className = 'drug-name-item';
        var row = document.createElement('div');
        row.className = 'drug-name-row';
        row.tabIndex = 0;
        row.setAttribute('role', 'button');
        row.dataset.action = config.selectAction;
        row.dataset.key = g.key;
        row.innerHTML =
          '<span class="drug-name-text">' + highlightMatch(g.name, query) + '</span>' +
          '<span class="drug-name-count">' + g.entryIds.length + '件</span>';
        li.appendChild(row);
        frag.appendChild(li);
      });
    });
    listEl.appendChild(frag);
  }

  function renderIndexCandidates(config) {
    var group = config.groups.filter(function (g) { return g.key === config.selectedKey; })[0];
    if (!group) {
      if (state.indexMode === 'category') state.selectedCategoryKey = null;
      else state.selectedDrugKey = null;
      renderIndexView();
      return;
    }

    var entries = group.entryIds.map(findHeading).filter(Boolean);

    var backLi = document.createElement('li');
    backLi.className = 'drug-back-row';
    var backRow = document.createElement('div');
    backRow.className = 'drug-back-button';
    backRow.tabIndex = 0;
    backRow.setAttribute('role', 'button');
    backRow.dataset.action = config.backAction;
    backRow.textContent = '← 一覧に戻る';
    backLi.appendChild(backRow);
    listEl.appendChild(backLi);

    var titleLi = document.createElement('li');
    titleLi.className = 'drug-selected-heading';
    titleLi.textContent = group.name + 'の候補(' + entries.length + '件)';
    listEl.appendChild(titleLi);

    if (entries.length === 0) {
      emptyEl.textContent = config.candidateNoneText;
      return;
    }
    emptyEl.textContent = '';

    var frag = document.createDocumentFragment();
    entries.forEach(function (h) {
      frag.appendChild(buildHeadingItemEl(h, '', true));
    });
    listEl.appendChild(frag);
  }

  function renderDrugAlphabetNav(availableGyouList) {
    drugAlphabetNavEl.innerHTML = GYOU_LIST.map(function (gy) {
      var disabled = availableGyouList.indexOf(gy) === -1;
      return '<button type="button" class="drug-gyou-jump" data-gyou="' + gy + '"' + (disabled ? ' disabled' : '') + '>' + gy + '</button>';
    }).join('');
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text);
    }
    return new Promise(function (resolve, reject) {
      try {
        var ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        var ok = document.execCommand('copy');
        document.body.removeChild(ta);
        if (ok) resolve(); else reject(new Error('execCommand failed'));
      } catch (err) {
        reject(err);
      }
    });
  }

  // ===== スマホ: 定型文を画面いっぱいに表示し、「← 一覧に戻る」で元の位置に戻す =====
  // 一覧と定型文を1画面ずつ切り替える。開くときに一覧のスクロール位置を覚えておき、
  // 戻るときにその位置へ戻す。スマホの「戻る」操作(ジェスチャー・戻るボタン)でも一覧に戻れるよう、
  // 開くときにブラウザの履歴を1つ積む。
  var MOBILE_QUERY = '(max-width: 899px)';
  var DETAIL_HISTORY_KEY = 'yakurekiDetailOpen';
  var mobileDetail = { open: false, listScrollY: 0, pushedHistory: false };

  function isMobileLayout() {
    return !!(window.matchMedia && window.matchMedia(MOBILE_QUERY).matches);
  }

  function openMobileDetail() {
    if (!mobileDetail.open) {
      mobileDetail.listScrollY = window.pageYOffset || document.documentElement.scrollTop || 0;
      mobileDetail.open = true;
      layoutEl.classList.add('is-detail-open');
      if (window.history && window.history.pushState) {
        try {
          var st = {};
          st[DETAIL_HISTORY_KEY] = true;
          window.history.pushState(st, '');
          mobileDetail.pushedHistory = true;
        } catch (err) { mobileDetail.pushedHistory = false; }
      }
    }
    window.scrollTo(0, 0);
  }

  // 一覧に戻す(選んだ見出しの色はそのまま残し、どこを見ていたか分かるようにする)。
  function closeMobileDetail() {
    if (!mobileDetail.open) return;
    mobileDetail.open = false;
    mobileDetail.pushedHistory = false;
    layoutEl.classList.remove('is-detail-open');
    window.scrollTo(0, mobileDetail.listScrollY);
  }

  function backToList() {
    if (mobileDetail.pushedHistory) {
      window.history.back(); // popstate で closeMobileDetail() が呼ばれる
    } else {
      closeMobileDetail();
    }
  }

  window.addEventListener('popstate', function () {
    closeMobileDetail();
  });

  // 再読み込み直後に、前に積んだ履歴が残っていたら消しておく(1回目の「戻る」が空振りしないように)。
  if (window.history && window.history.state && window.history.state[DETAIL_HISTORY_KEY]) {
    try { window.history.replaceState(null, ''); } catch (err) { /* ignore */ }
  }

  // 「← 一覧に戻る」をヘッダーのすぐ下に固定するため、ヘッダーの高さをCSSに渡す。
  function updateHeaderHeightVar() {
    if (!appHeaderEl) return;
    document.documentElement.style.setProperty('--app-header-h', appHeaderEl.offsetHeight + 'px');
  }
  updateHeaderHeightVar();
  window.addEventListener('resize', updateHeaderHeightVar);
  if (window.ResizeObserver && appHeaderEl) {
    new ResizeObserver(updateHeaderHeightVar).observe(appHeaderEl);
  }

  function selectHeading(id) {
    var mobile = isMobileLayout();
    // スマホで、一覧に戻ったあと同じ見出しをもう一度押したときは、選択を外さずに開き直す
    // (入力した値もそのまま残す)。
    if (mobile && state.selectedId === id) {
      openMobileDetail();
      return;
    }
    state.selectedId = state.selectedId === id ? null : id;
    // 別のテンプレートに移動したら◯◯自動入力の入力値は引き継がない。
    state.placeholderValues = {};
    render();
    renderDetailPane();
    detailPaneEl.scrollTop = 0;
    if (state.selectedId && mobile) {
      openMobileDetail();
    }
  }

  listEl.addEventListener('click', function (e) {
    var actionEl = e.target.closest('[data-action]');
    if (!actionEl) return;

    if (actionEl.dataset.action === 'toggle-group') {
      var card = e.target.closest('.group-card');
      if (!card) return;
      var groupId = card.dataset.groupId;
      if (state.expandedGroupIds[groupId]) {
        delete state.expandedGroupIds[groupId];
      } else {
        state.expandedGroupIds[groupId] = true;
      }
      render();
      return;
    }

    if (actionEl.dataset.action === 'toggle-section') {
      var sectionLi = e.target.closest('.section-item');
      if (!sectionLi) return;
      var sectionId = sectionLi.dataset.sectionId;
      if (state.expandedSectionIds[sectionId]) {
        delete state.expandedSectionIds[sectionId];
      } else {
        state.expandedSectionIds[sectionId] = true;
      }
      render();
      return;
    }

    if (actionEl.dataset.action === 'search-filter') {
      state.searchGroupFilter = actionEl.dataset.groupId || null;
      render();
      return;
    }

    if (actionEl.dataset.action === 'select') {
      var li = e.target.closest('.heading-item');
      if (!li) return;
      selectHeading(li.dataset.id);
      return;
    }

    if (actionEl.dataset.action === 'select-drug') {
      state.selectedDrugKey = actionEl.dataset.key;
      render();
      return;
    }

    if (actionEl.dataset.action === 'back-to-drug-list') {
      state.selectedDrugKey = null;
      render();
      return;
    }

    if (actionEl.dataset.action === 'select-category') {
      state.selectedCategoryKey = actionEl.dataset.key;
      render();
      return;
    }

    if (actionEl.dataset.action === 'back-to-category-list') {
      state.selectedCategoryKey = null;
      render();
    }
  });

  listEl.addEventListener('keydown', function (e) {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    var actionEl = e.target.closest(
      '[data-action="select"], [data-action="toggle-group"], [data-action="toggle-section"], ' +
      '[data-action="select-drug"], [data-action="back-to-drug-list"], ' +
      '[data-action="select-category"], [data-action="back-to-category-list"]'
    );
    if (!actionEl) return;
    e.preventDefault();
    actionEl.click();
  });

  drugAlphabetNavEl.addEventListener('click', function (e) {
    var btn = e.target.closest('.drug-gyou-jump');
    if (!btn || btn.disabled) return;
    var target = document.getElementById('drugGyou-' + btn.dataset.gyou);
    if (target) target.scrollIntoView({ block: 'start', behavior: 'smooth' });
  });

  function updateSearchPlaceholder() {
    if (state.view !== 'index') {
      searchInput.placeholder = '🔍 見出しを検索…';
      return;
    }
    searchInput.placeholder = state.indexMode === 'category' ? '🔍 薬効分類名を検索…' : '🔍 薬品名を検索…';
  }

  viewTabButtons.forEach(function (btn) {
    btn.addEventListener('click', function () {
      var view = btn.dataset.view;
      if (state.view === view) return;
      state.view = view;
      indexSubtabsEl.hidden = view !== 'index';
      updateSearchPlaceholder();
      viewTabButtons.forEach(function (b) {
        var active = b === btn;
        b.classList.toggle('active', active);
        b.setAttribute('aria-selected', active ? 'true' : 'false');
      });
      render();
    });
  });

  indexSubtabButtons.forEach(function (btn) {
    btn.addEventListener('click', function () {
      var mode = btn.dataset.indexMode;
      if (state.indexMode === mode) return;
      state.indexMode = mode;
      updateSearchPlaceholder();
      indexSubtabButtons.forEach(function (b) {
        b.classList.toggle('active', b === btn);
      });
      render();
    });
  });

  // コピー ボタン自体も1秒間だけ「コピーしました!」表示に変える(クリックした実感を持たせる)。
  function showCopyFeedback(btn) {
    if (btn._copyFeedbackTimer) {
      clearTimeout(btn._copyFeedbackTimer);
    } else {
      btn._copyFeedbackOriginalText = btn.textContent;
    }
    btn.textContent = 'コピーしました!✅';
    btn.classList.add('copy-btn-success');
    btn.classList.remove('copy-btn-pending');
    btn._copyFeedbackTimer = setTimeout(function () {
      btn.textContent = btn._copyFeedbackOriginalText;
      btn.classList.remove('copy-btn-success');
      btn._copyFeedbackTimer = null;
      updateCopyButtons(); // 未入力のままコピーしたときは「未入力 あとN」の表示に戻す
    }, 1000);
  }

  detailPaneEl.addEventListener('click', function (e) {
    if (e.target.closest('[data-action="back-to-list"]')) {
      backToList();
      return;
    }
    var actionEl = e.target.closest('[data-action="copy"], [data-action="copy-anyway"]');
    if (!actionEl) return;
    copyBlockByButton(actionEl, actionEl.dataset.action === 'copy-anyway' ? 'anyway' : 'button');
  });

  // コピーボタン(data-block-index付き)のブロックを、今の入力値で置換してコピーする。
  // mode: 'button' コピーボタン。未入力の◯◯が残っていればコピーせず、その欄に移動する。
  //       'anyway' 「このままコピー」。未入力の◯◯は◯◯のままコピーする。
  //       'auto'   候補を選んだときの自動コピー。未入力が残っていれば何もしない。
  // 戻り値: コピーを始めたら Promise、始めなかったら false。
  function copyBlockByButton(actionEl, mode) {
    var heading = state.selectedId ? findHeading(state.selectedId) : null;
    var blockIndex = Number(actionEl.dataset.blockIndex);
    var targetBlock = heading && heading.effectiveBlocks && heading.effectiveBlocks[blockIndex];
    if (!targetBlock) return false;

    var hasPlaceholders = TemplateParser.extractPlaceholders(targetBlock.block).length > 0;
    var placeholderValues = state.placeholderValues;
    var textToCopy = targetBlock.block;
    if (hasPlaceholders) {
      var missing = unfilledLabelsOf(targetBlock);
      if (missing.length && mode === 'auto') return false;
      if (missing.length && mode !== 'anyway') {
        goToMissingFields(missing);
        return false;
      }
      textToCopy = TemplateParser.applyPlaceholders(targetBlock.block, placeholderValues);
    }

    return copyText(textToCopy).then(function () {
      setStatus('「' + hideNoLabel(targetBlock.title) + '」の内容をコピーしました。', 'success');
      var row = actionEl.closest('.copy-row');
      showCopyFeedback((row && row.querySelector('.copy-btn')) || actionEl);
      // 入力値はコピー後も残す(消すのは×ボタン/Escキー、または別のテンプレートへの移動時)。
      return true;
    }).catch(function () {
      setStatus('コピーに失敗しました。お手数ですが、選択して手動でコピーしてください。', 'error');
      return false;
    });
  }

  // 選ぶだけの欄(例: Do 体調変化ないの「患者の言葉」)で候補を押したら、
  // その欄を含むブロックの◯◯がすべて埋まっていれば、その場でコピーする(コピーボタンを押す手間を省く)。
  // 戻り値: コピーを始めたブロックのPromiseの配列(なければ空)。
  function autoCopyAfterSelect(label) {
    var heading = state.selectedId ? findHeading(state.selectedId) : null;
    if (!heading || !heading.effectiveBlocks) return [];
    var started = [];
    var btns = detailPaneEl.querySelectorAll('.copy-btn[data-action="copy"]');
    for (var i = 0; i < btns.length; i++) {
      var b = heading.effectiveBlocks[Number(btns[i].dataset.blockIndex)];
      if (!b || TemplateParser.extractPlaceholders(b.block).indexOf(label) === -1) continue;
      var p = copyBlockByButton(btns[i], 'auto');
      if (p) started.push(p);
    }
    return started;
  }

  searchInput.addEventListener('input', function () {
    state.filter = searchInput.value;
    state.searchGroupFilter = null;
    // インデックスで項目を選択中でも、検索入力したら一覧(振り出し)に戻して検索結果を出す。
    state.selectedDrugKey = null;
    state.selectedCategoryKey = null;
    render();
  });

  function importHtml(htmlString, sourceLabel) {
    try {
      var headings = TemplateParser.parseTemplateHtml(htmlString);
      state.headings = headings;
      state.drugGroups = TemplateParser.buildDrugIndex(headings);
      state.categoryGroups = TemplateParser.buildCategoryIndex(headings);
      state.selectedId = null;
      state.selectedDrugKey = null;
      state.selectedCategoryKey = null;
      state.filter = '';
      state.expandedGroupIds = {};
      state.placeholderValues = {};
      searchInput.value = '';
      render();
      renderDetailPane();

      var saved = saveToStorage(headings);
      if (saved) {
        setStatus(sourceLabel + 'を取り込みました(見出し' + headings.length + '件)。', 'success');
      } else {
        setStatus(sourceLabel + 'を取り込みましたが、保存に失敗しました(ブラウザのストレージ容量制限などが考えられます)。今回開いている間は利用できますが、次回は復元されません。', 'error');
      }
    } catch (err) {
      setStatus('取り込みに失敗しました: ' + err.message, 'error');
    }
  }

  // 手動でのHTML取り込みUIは廃止した(共有テンプレートの更新はリポジトリの
  // data/template.htmlを直接差し替える運用に統一したため)。
  // ただし自動テストからはHTML文字列を直接取り込めると都合が良いため、
  // importHtmlをテスト用フックとして公開しておく。
  window.__importHtmlForTest = importHtml;

  // 全端末で同じ内容を見られるよう、まずリポジトリに同梱された共有テンプレート
  // (data/template.html)を自動取得する。取得できない場合(オフライン・file://で
  // 直接開いた場合など)のみ、以前ブラウザに保存された内容にフォールバックする。
  (function restoreOnLoad() {
    setStatus('共有テンプレートを読み込み中…', null);
    fetch(TEMPLATE_URL, { cache: 'no-store' })
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.text();
      })
      .then(function (html) {
        importHtml(html, '共有テンプレート');
      })
      .catch(function () {
        var restored = loadFromStorage();
        if (restored && restored.length) {
          state.headings = restored;
          state.drugGroups = TemplateParser.buildDrugIndex(restored);
          state.categoryGroups = TemplateParser.buildCategoryIndex(restored);
          setStatus('共有テンプレートを取得できなかったため、このブラウザに保存されていた内容を復元しました(見出し' + restored.length + '件)。', 'error');
        } else {
          setStatus('共有テンプレートを取得できませんでした。オフラインの場合は接続を確認するか、下の「更新」からHTMLファイルを取り込んでください。', 'error');
        }
        render();
        renderDetailPane();
      });
  })();
})();







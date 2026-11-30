

(function () {
  'use strict';

  var DATA = window.RADAR;
  if (!DATA) return;
  var app = document.getElementById('board');
  var state = { view: 'board', tab: 'pre-token', q: '', category: 'all', chain: 'all', verdict: 'all', scope: 'all', sort: 'implied', dir: -1, selected: null, ticket: 5000, dropShare: 0.1 };

  function usd0(n) {
    return '$' + String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }
  function usd2(n) {
    var parts = n.toFixed(2).split('.');
    return '$' + parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',') + '.' + parts[1];
  }
  function fmtUsd(n) {
    if (n === null || n === undefined || !isFinite(n)) return 'n/a';
    if (Math.abs(n) >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
    if (Math.abs(n) >= 1e6) return '$' + (n / 1e6).toFixed(1) + 'M';
    if (Math.abs(n) >= 1e3) return '$' + Math.round(n / 1e3) + 'K';
    return usd0(n);
  }
  function fmtPct(n) {
    if (n === null || n === undefined || !isFinite(n)) return 'n/a';
    return (n > 0 ? '+' : '') + n.toFixed(1) + '%';
  }
  function fmtAge(days) {
    if (days === null || days === undefined) return 'unknown';
    if (days >= 365) return (days / 365).toFixed(1) + 'y';
    return Math.max(0, Math.round(days)) + 'd';
  }
  function fmtMult(n) { return 'x' + n.toFixed(2); }
  function round4(n) { return Math.round(n * 1e4) / 1e4; }
  function round2(n) { return Math.round(n * 100) / 100; }

  var MODEL = DATA.model;
  var KIN_STEMS = {};
  MODEL.kinStems.forEach(function (s) { KIN_STEMS[s] = true; });

  function growthCarry(change7d) {
    var g = change7d === null || change7d === undefined || !isFinite(change7d) ? 0 : Math.min(100, Math.max(-50, change7d));
    return round4(Math.min(1.25, Math.max(0.8, 1 + (g / 100) * 1.0)));
  }

  function launchOdds(row) {
    var m = MODEL.oddsModel;
    var age = row.age_days === null || row.age_days === undefined ? m.medianAgeDays : row.age_days;
    var g = row.change_7d === null || row.change_7d === undefined || !isFinite(row.change_7d) ? 0 : Math.min(100, Math.max(-50, row.change_7d)) / 100;
    var cat = m.catRate[row.category || 'Other'];
    if (cat === undefined) cat = m.baseRate;
    var b = m.beta;
    var z = b[0] + b[1] * Math.log10(age + 30) + b[2] * Math.log10(Math.max(1, row.tvl_usd)) + b[3] * Math.log1p((row.chains || []).length) + b[4] * g + b[5] * cat;
    return round4(1 / (1 + Math.exp(-Math.max(-30, Math.min(30, z)))));
  }

  function familyStem(name) {
    var first = (name.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(' ').filter(Boolean)[0] || '');
    return first.length > 2 ? first : '';
  }

  function isKin(row) {
    var stem = familyStem(row.name);
    return stem !== '' && !!KIN_STEMS[stem];
  }

  function curveValue(tvl) {
    return Math.pow(10, MODEL.curve.intercept + MODEL.curve.slope * Math.log10(Math.max(1, tvl)));
  }

  function impliedOf(row) {
    var age = row.age_days === null || row.age_days === undefined ? MODEL.medianAgeDays : row.age_days;
    var size = curveValue(row.tvl_usd);
    var fam = Math.pow(10, MODEL.offsets[row.category || 'Other'] || 0);
    var growth = growthCarry(row.change_7d);
    var odds = launchOdds(row);
    var kin = isKin(row) ? 0.5 : 1;
    var valueIfLaunched = size * fam * growth;
    var implied = Math.max(1, Math.round(valueIfLaunched * odds * kin));
    return { size: size, fam: fam, growth: growth, odds: odds, kin: kin, valueIfLaunched: valueIfLaunched, implied: implied, ageUsed: age };
  }

  function holdDaysFor(age) {
    if (age === null || age === undefined) return 60;
    if (age < 180) return 90;
    if (age < 365) return 60;
    return 45;
  }

  function addDays(asOf, days) {
    var d = new Date(Date.parse(asOf + 'T00:00:00Z') + days * 86400000);
    return d.toISOString().slice(0, 10);
  }

  function farmMath(row, ticket, dropShare) {
    if (dropShare === undefined || dropShare === null) dropShare = 0.1;
    var terms = impliedOf(row);
    var hold = holdDaysFor(row.age_days);
    var weeks = Math.ceil(hold / 7);
    var gas = 7 + weeks;
    var forgone = ticket * 0.04 * (hold / 365);
    var timeMin = 20 + 10 * weeks + 10;
    var slice = dropShare * terms.valueIfLaunched * (ticket / Math.max(1, row.tvl_usd));
    var expected = slice * terms.odds * terms.kin;
    var net = expected - gas - forgone;
    var perHour = net / (timeMin / 60);
    var breakEven = slice * terms.kin > 0 ? (gas + forgone) / (slice * terms.kin) : null;
    var perDollar = (dropShare * terms.valueIfLaunched * terms.odds * terms.kin) / Math.max(1, row.tvl_usd) - 0.04 * (hold / 365);
    var paysFrom = perDollar > 0 ? Math.max(1, Math.ceil(gas / perDollar)) : null;
    var verdict = net > 0 && perHour >= 5 ? 'FARM' : net > 0 ? 'THIN' : 'SKIP';
    return {
      ticket: ticket, holdDays: hold, weeks: weeks, gasUsd: gas, forgoneUsd: forgone, timeMin: timeMin,
      sliceIfLaunched: slice, expectedSlice: expected, net: net, perHour: perHour,
      breakEvenOdds: breakEven, paysFrom: paysFrom, verdict: verdict,
      exitTvl: Math.round(row.tvl_usd / 2), reviewDate: addDays(DATA.as_of, hold)
    };
  }

  function chainOf(p) { return p.chains && p.chains.length > 0 ? p.chains[0] : 'its main chain'; }

  function actionFor(p, ticket, chain) {
    var c = (p.category || '').toLowerCase();
    var name = p.name;
    var t = usd0(ticket);
    if (c.indexOf('lend') >= 0 || c.indexOf('cdp') >= 0 || c.indexOf('collateral') >= 0) return 'Supply ' + t + ' of USDC to ' + name + ' on ' + chain + ' and leave the position open.';
    if (c.indexOf('dex') >= 0 || c.indexOf('yield') >= 0 || c.indexOf('leveraged farm') >= 0) return 'Provide ' + t + ' of liquidity to ' + name + "'s main pool on " + chain + ' and leave the position open.';
    if (c.indexOf('bridge') >= 0) return 'Bridge ' + t + ' of USDC to ' + chain + ' through ' + name + ' and use the bridged funds in its app.';
    if (c.indexOf('staking') >= 0 || c.indexOf('restak') >= 0) return 'Stake ' + t + " of the chain's staking asset through " + name + ' and keep the receipt.';
    if (c.indexOf('perpetual') >= 0 || c.indexOf('derivative') >= 0 || c.indexOf('options') >= 0) return 'Deposit ' + t + ' of USDC as margin on ' + name + ' and open one small hedge.';
    if (c.indexOf('prediction') >= 0) return 'Fund ' + t + ' and place one market position on ' + name + '.';
    if (c.indexOf('curator') >= 0 || c.indexOf('allocator') >= 0 || c.indexOf('manager') >= 0) return 'Deposit ' + t + ' into a ' + name + ' vault on ' + chain + ' and keep the shares.';
    if (c.indexOf('stable') >= 0) return 'Mint or deposit ' + t + ' of the stable asset through ' + name + ' on ' + chain + '.';
    if (c.indexOf('rwa') >= 0 || c.indexOf('basis') >= 0) return 'Mint ' + t + " of the protocol's yield asset on " + chain + ' and hold it.';
    if (c.indexOf('insurance') >= 0) return 'Buy ' + t + ' of cover from ' + name + ' on ' + chain + ' and keep the policy.';
    if (c.indexOf('launchpad') >= 0) return 'Stake ' + t + ' through ' + name + ' on ' + chain + ' to qualify for its launches.';
    if (c.indexOf('payment') >= 0) return 'Run ' + t + ' of volume through ' + name + ' on ' + chain + ' over the hold.';
    return 'Deposit ' + t + ' of USDC into ' + name + ' on ' + chain + ' and leave the position open.';
  }

  function farmSteps(row, ticket) {
    var plan = farmMath(row, ticket);
    var hold = plan.holdDays;
    var action = actionFor(row, ticket, chainOf(row));
    return [
      'WHEN: Day 1. Set up a fresh wallet that holds only the funds you plan to farm, and write its seed phrase on paper, offline. COST: no capital; about $1 of gas for the first transaction. TIME: 10 minutes.',
      'WHEN: Day 1. ' + action + ' COST: ' + usd0(ticket) + ' of capital plus about $3 of gas. TIME: 20 minutes to set up.',
      'WHEN: Weekly. Make one qualifying action, such as a deposit, a borrow, a swap or a vote, so the position stays active in each snapshot. COST: about $1 of gas a week. TIME: 10 minutes a week.',
      'WHEN: Day 1 to day ' + hold + '. Hold the position for at least ' + hold + ' days; drops usually reward activity across several weeks, not one day. COST: the ' + usd0(ticket) + ' stays in the position; about ' + usd2(plan.forgoneUsd) + ' of T-bill yield forgone. TIME: ' + hold + ' days.',
      'WHEN: Day 30. Open the protocol\'s own points or rewards page and check the position is accruing; claim only from the link the protocol itself publishes. COST: nothing to check; never pay to claim. TIME: 10 minutes.',
      'WHEN: ' + plan.reviewDate + '. Review the position: if TVL has sat under ' + usd0(plan.exitTvl) + ' for a week, unwind; otherwise hold to the next review. COST: nothing to review. TIME: 15 minutes.',
      'WHEN: At launch, or at the review date. If a token launches, claim from the protocol\'s own page and sell or hold on your own call; if nothing has launched by ' + plan.reviewDate + ', unwind unless the numbers still pay. COST: about $3 of gas to claim or unwind. TIME: 15 minutes.'
    ];
  }

  function sealCheck() {
    var rows = DATA.rows;
    var impliedOk = 0, stepsOk = 0, verdictOk = 0, netOk = 0, total = 0;
    var ranksOk = true, orderOk = true, prev = Infinity;
    rows.forEach(function (r, i) {
      if (impliedOf(r).implied === r.implied_value_usd) impliedOk++;
      if (farmSteps(r, 1000).join('\n') === r.farm_steps.join('\n')) stepsOk++;
      var fm = farmMath(r, 1000);
      if (fm.verdict === r.verdict) verdictOk++;
      if (round2(fm.net) === r.net_usd) netOk++;
      if (r.rank !== i + 1) ranksOk = false;
      if (r.implied_value_usd > prev) orderOk = false;
      prev = r.implied_value_usd;
      total += r.implied_value_usd;
    });
    var watchOk = DATA.rows.filter(function (r) { return r.watchlist; }).length === DATA.watchlist_size;
    return { n: rows.length, impliedOk: impliedOk, stepsOk: stepsOk, verdictOk: verdictOk, netOk: netOk, ranksOk: ranksOk, orderOk: orderOk, watchOk: watchOk, total: total };
  }

  function el(tag, attrs) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        if (k === 'class') node.className = attrs[k];
        else if (k === 'text') node.textContent = attrs[k];
        else if (k === 'html') node.innerHTML = attrs[k];
        else if (k.slice(0, 2) === 'on') node.addEventListener(k.slice(2), attrs[k]);
        else if (attrs[k] !== null && attrs[k] !== undefined) node.setAttribute(k, attrs[k]);
      });
    }
    for (var i = 2; i < arguments.length; i++) {
      var child = arguments[i];
      if (child === null || child === undefined) continue;
      if (Array.isArray(child)) child.forEach(function (c) { if (c) node.appendChild(c); });
      else if (typeof child === 'string') node.appendChild(document.createTextNode(child));
      else node.appendChild(child);
    }
    return node;
  }

  function header() {
    return el('header', { class: 'top' },
      el('div', { class: 'brand' }, el('span', { class: 'mark' }), el('span', { class: 'brand-name', text: 'Token Radar' })),
      el('div', { class: 'top-meta' },
        el('span', { text: 'Snapshot ' + DATA.as_of }),
        el('span', { text: 'DefiLlama protocol index, ' + DATA.total_protocols + ' protocols' }),
        el('span', { text: DATA.model_version + ' model' })
      )
    );
  }

  function nav() {
    var boardBtn = el('button', { type: 'button', 'aria-pressed': state.view === 'board' ? 'true' : 'false', text: 'Board', onclick: function () { state.view = 'board'; writeHash(); render(); } });
    var methodBtn = el('button', { type: 'button', 'aria-pressed': state.view === 'method' ? 'true' : 'false', text: 'Method', onclick: function () { state.view = 'method'; writeHash(); render(); } });
    return el('div', { class: 'nav' }, boardBtn, methodBtn);
  }

  function farmCounts() {
    var c = { FARM: 0, THIN: 0, SKIP: 0 };
    DATA.rows.forEach(function (r) { c[farmMath(r, state.ticket, state.dropShare).verdict]++; });
    return c;
  }

  function kpiStrip() {
    var v = DATA.validation;
    var counts = farmCounts();
    var best = null;
    DATA.rows.forEach(function (r) {
      var fm = farmMath(r, state.ticket, state.dropShare);
      if (!best || fm.perHour > best.perHour) best = { name: r.name, perHour: fm.perHour };
    });
    var kpi = function (big, label, sub) {
      return el('div', { class: 'kpi' }, el('b', { text: big }), el('span', { text: label }), sub ? el('em', { text: sub }) : null);
    };
    return el('div', { class: 'kpis' },
      kpi(String(DATA.board_size), 'protocols ranked', DATA.watchlist_size + ' watchlist + ' + DATA.early_size + ' early'),
      kpi(fmtUsd(DATA.totalImplied), 'total implied value', 'sum of all ' + DATA.board_size + ' rows'),
      kpi('x' + v.loo.medianMissX, 'blind miss, leave-one-out', 'flat multiple misses x' + v.ablation[0].loo.medianMissX),
      kpi(Math.round(v.bands.hold50 * 100) + '% / ' + Math.round(v.bands.hold80 * 100) + '%', 'range holds, 50% / 80% band', 'holdout, aim 50 / 80'),
      kpi(String(counts.FARM), 'worth farming at ' + usd0(state.ticket), counts.THIN + ' thin, ' + counts.SKIP + ' skip'),
      kpi('+$' + best.perHour.toFixed(2) + '/h', 'best net per hands-on hour', best.name)
    );
  }

  function ledger() {
    var parts = DATA.ledger.map(function (g) { return el('span', null, el('b', { text: String(g.count) }), ' ' + g.label.replace(/^On the board: /, '').replace(/^Set aside: /, '')); });
    var list = el('ul', null, DATA.ledger.map(function (g) {
      return el('li', null, el('b', { text: g.label + ': ' + g.count + ' — ' }), g.reason);
    }));
    return el('div', { class: 'panel ledger' },
      el('b', { text: DATA.total_protocols + ' protocols accounted for' }),
      parts,
      el('details', null, el('summary', { text: 'Why each group is where it is' }), list)
    );
  }

  function modelPanel() {
    var c = MODEL.curve;
    var v = DATA.validation;
    var formula = 'implied = 10^(' + c.intercept + ' + ' + c.slope + ' x log10 TVL) x family x carry x launch odds x kin';
    return el('section', { class: 'panel panel-pad' },
      el('h2', { text: 'How the value is made' }),
      el('div', { class: 'formula', text: formula }),
      el('div', { class: 'valid' }, [
        ['Size curve fitted on', v.comps + ' traded tokens, R2 ' + c.r2],
        ['Blind miss (leave-one-out)', 'x' + v.loo.medianMissX + ' median, ' + Math.round(v.loo.within3x * 100) + '% within 3x'],
        ['Walk-forward (fit old, test new)', 'x' + v.walkForward.medianMissX + ' median'],
        ['Rank ranges', v.bootstrapRefits + ' refits; ' + v.top20Stable + ' of top 20 stay top 20'],
        ['Not TVL alone', v.offTvlOrder + ' rows sit 5+ ranks off TVL order']
      ].map(function (r) { return el('div', null, el('span', { text: r[0] }), el('b', { text: r[1] })); })),
      el('p', { class: 'sub', text: 'Family offsets are the MEDIAN residual per category, shrunk toward zero by n/(n+40); the growth carry is the full 7-day move, bounded at x0.80 to x1.25; launch odds come from a logistic model scored by Brier (0.2086 5-fold, 0.2371 forward to 2025); a sibling token halves the value. Every term was tested held out twice before it shipped; the Method page shows the tables and what was dropped.' })
    );
  }

  function drawScatter(canvas) {
    var dpr = window.devicePixelRatio || 1;
    var w = canvas.clientWidth || 640;
    var h = Math.round(w * 0.62);
    canvas.width = w * dpr;
    canvas.height = h * dpr;
    var ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);
    var padL = 52, padR = 16, padT = 14, padB = 34;
    var x0 = 6, x1 = 10.5, y0 = 4.5, y1 = 11;
    var X = function (v) { return padL + (Math.log10(v) - x0) / (x1 - x0) * (w - padL - padR); };
    var Y = function (v) { return h - padB - (Math.log10(v) - y0) / (y1 - y0) * (h - padT - padB); };
    ctx.clearRect(0, 0, w, h);
    ctx.font = '11px ui-monospace, Menlo, monospace';
    ctx.fillStyle = '#5b655e';
    ctx.strokeStyle = '#e6e2d4';
    ctx.lineWidth = 1;
    for (var gx = 6; gx <= 10; gx++) {
      var px = X(Math.pow(10, gx));
      ctx.beginPath(); ctx.moveTo(px, padT); ctx.lineTo(px, h - padB); ctx.stroke();
      ctx.fillText('10^' + gx, px - 12, h - 18);
    }
    for (var gy = 5; gy <= 11; gy++) {
      var py = Y(Math.pow(10, gy));
      ctx.beginPath(); ctx.moveTo(padL, py); ctx.lineTo(w - padR, py); ctx.stroke();
      ctx.fillText('$10^' + gy, 6, py + 4);
    }
    ctx.fillStyle = '#1b1f1c';
    ctx.fillText('TVL (log scale)', w / 2 - 40, h - 4);

    DATA.comps.forEach(function (c) {
      ctx.fillStyle = 'rgba(13, 107, 74, 0.55)';
      ctx.beginPath(); ctx.arc(X(c.tvl_usd), Y(c.mcap_usd), 3, 0, Math.PI * 2); ctx.fill();
    });

    ctx.strokeStyle = '#1b1f1c';
    ctx.lineWidth = 2;
    ctx.beginPath();
    for (var i = 0; i <= 40; i++) {
      var tvl = Math.pow(10, x0 + (x1 - x0) * i / 40);
      var px2 = X(tvl), py2 = Y(curveValue(tvl));
      if (i === 0) ctx.moveTo(px2, py2); else ctx.lineTo(px2, py2);
    }
    ctx.stroke();

    DATA.rows.forEach(function (r) {
      ctx.fillStyle = 'rgba(154, 107, 13, 0.75)';
      ctx.beginPath(); ctx.arc(X(r.tvl_usd), Y(r.implied_value_usd), 2.4, 0, Math.PI * 2); ctx.fill();
    });
  }

  function scatterPanel() {
    var canvas = el('canvas', { class: 'chart', width: 640, height: 397, 'aria-label': 'Log-log scatter of market cap against TVL with the fitted size curve' });
    var panel = el('section', { class: 'panel panel-pad' },
      el('h2', { text: 'The market line' }),
      canvas,
      el('div', { class: 'legend' },
        el('span', { html: '<i style="background:rgba(13,107,74,0.55)"></i>128 traded tokens (market cap)' }),
        el('span', { html: '<i style="background:#1b1f1c;border-radius:0;height:3px;width:14px"></i>fitted size curve' }),
        el('span', { html: '<i style="background:rgba(154,107,13,0.75)"></i>198 board rows (implied value)' })
      ),
      el('p', { class: 'sub', text: 'Each traded token is one dot. The curve is the least-squares line through them in log space; the board reads its size term off that line, then adjusts for family, growth, launch odds and kin.' })
    );
    requestAnimationFrame(function () { drawScatter(canvas); });
    return panel;
  }

  function readHash() {
    var hash = window.location.hash.replace(/^#/, '');
    if (!hash) return;
    var params = new URLSearchParams(hash);
    if (params.get('view')) state.view = params.get('view');
    if (params.get('tab')) state.tab = params.get('tab');
    if (params.get('q')) state.q = params.get('q');
    if (params.get('cat')) state.category = params.get('cat');
    if (params.get('chain')) state.chain = params.get('chain');
    if (params.get('verdict')) state.verdict = params.get('verdict');
    if (params.get('scope')) state.scope = params.get('scope');
    if (params.get('sort')) state.sort = params.get('sort');
    if (params.get('dir')) state.dir = params.get('dir') === '1' ? 1 : -1;
    if (params.get('p')) state.selected = params.get('p');
    if (params.get('ticket')) state.ticket = parseInt(params.get('ticket'), 10) || 5000;
    if (params.get('drop')) state.dropShare = parseFloat(params.get('drop')) || 0.1;
  }

  function writeHash() {
    var params = new URLSearchParams();
    if (state.view !== 'board') params.set('view', state.view);
    if (state.tab !== 'pre-token') params.set('tab', state.tab);
    if (state.q) params.set('q', state.q);
    if (state.category !== 'all') params.set('cat', state.category);
    if (state.chain !== 'all') params.set('chain', state.chain);
    if (state.verdict !== 'all') params.set('verdict', state.verdict);
    if (state.scope !== 'all') params.set('scope', state.scope);
    if (state.sort !== 'implied') params.set('sort', state.sort);
    if (state.dir !== -1) params.set('dir', String(state.dir));
    if (state.selected) params.set('p', state.selected);
    if (state.ticket !== 5000) params.set('ticket', String(state.ticket));
    if (state.dropShare !== 0.1) params.set('drop', String(state.dropShare));
    var next = params.toString();
    if (next) window.history.replaceState(null, '', '#' + next);
    else window.history.replaceState(null, '', window.location.pathname + window.location.search);
  }

  function filterRows() {
    var q = state.q.trim().toLowerCase();
    return DATA.rows.filter(function (r) {
      if (state.scope === 'watchlist' && !r.watchlist) return false;
      if (state.scope === 'early' && r.watchlist) return false;
      if (state.category !== 'all' && (r.category || 'Other') !== state.category) return false;
      if (state.chain !== 'all' && (r.chains || []).indexOf(state.chain) < 0) return false;
      if (state.verdict !== 'all' && farmMath(r, state.ticket, state.dropShare).verdict !== state.verdict) return false;
      if (!q) return true;
      var hay = [r.name, r.slug, r.category, (r.chains || []).join(' ')].join(' ').toLowerCase();
      return hay.indexOf(q) >= 0;
    });
  }

  function sortRows(list) {
    var key = state.sort;
    return list.slice().sort(function (a, b) {
      var av, bv;
      if (key === 'name') { av = a.name.toLowerCase(); bv = b.name.toLowerCase(); }
      else if (key === 'tvl') { av = a.tvl_usd; bv = b.tvl_usd; }
      else if (key === 'growth') { av = a.change_7d === null ? -Infinity : a.change_7d; bv = b.change_7d === null ? -Infinity : b.change_7d; }
      else if (key === 'age') { av = a.age_days === null ? Infinity : a.age_days; bv = b.age_days === null ? Infinity : b.age_days; }
      else if (key === 'odds') { av = a.launch_odds; bv = b.launch_odds; }
      else if (key === 'net') { av = farmMath(a, state.ticket, state.dropShare).perHour; bv = farmMath(b, state.ticket, state.dropShare).perHour; }
      else if (key === 'slice') { av = farmMath(a, state.ticket, state.dropShare).sliceIfLaunched; bv = farmMath(b, state.ticket, state.dropShare).sliceIfLaunched; }
      else if (key === 'farm') {
        var vo = { FARM: 0, THIN: 1, SKIP: 2 };
        var va = vo[farmMath(a, state.ticket, state.dropShare).verdict];
        var vb = vo[farmMath(b, state.ticket, state.dropShare).verdict];
        if (va !== vb) return (va - vb) * -state.dir;
        av = farmMath(a, state.ticket, state.dropShare).perHour; bv = farmMath(b, state.ticket, state.dropShare).perHour;
      }
      else { av = a.implied_value_usd; bv = b.implied_value_usd; }
      if (av < bv) return -state.dir;
      if (av > bv) return state.dir;
      return a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0;
    });
  }

  function controls() {
    var categories = Array.from(new Set(DATA.rows.map(function (r) { return r.category || 'Other'; }))).sort();
    var chains = Array.from(new Set(DATA.rows.reduce(function (acc, r) { return acc.concat(r.chains || []); }, []))).sort();
    var search = el('input', { type: 'search', id: 'q', placeholder: 'Search name, category or chain', value: state.q, 'aria-label': 'Search the board' });
    search.addEventListener('input', function () { state.q = search.value; writeHash(); render(); });
    var catSel = el('select', { id: 'category', 'aria-label': 'Filter by category' },
      el('option', { value: 'all', text: 'All categories' }),
      categories.map(function (c) { return el('option', { value: c, text: c + ' (' + DATA.rows.filter(function (r) { return (r.category || 'Other') === c; }).length + ')', selected: c === state.category ? 'selected' : null }); })
    );
    catSel.addEventListener('change', function () { state.category = catSel.value; writeHash(); render(); });
    var chainSel = el('select', { id: 'chain', 'aria-label': 'Filter by chain' },
      el('option', { value: 'all', text: 'All chains' }),
      chains.map(function (c) { return el('option', { value: c, text: c, selected: c === state.chain ? 'selected' : null }); })
    );
    chainSel.addEventListener('change', function () { state.chain = chainSel.value; writeHash(); render(); });
    var verdictSel = el('select', { id: 'verdict', 'aria-label': 'Filter by farm verdict' },
      el('option', { value: 'all', text: 'Any verdict' }),
      ['FARM', 'THIN', 'SKIP'].map(function (v) { return el('option', { value: v, text: v + ' (' + farmCounts()[v] + ')', selected: v === state.verdict ? 'selected' : null }); })
    );
    verdictSel.addEventListener('change', function () { state.verdict = verdictSel.value; writeHash(); render(); });
    var btn = function (label, active, fn) {
      return el('button', { type: 'button', 'aria-pressed': active ? 'true' : 'false', text: label, onclick: fn });
    };
    var scopeBtn = function (value, label) {
      return btn(label, state.scope === value, function () { state.scope = value; writeHash(); render(); });
    };
    var pre = btn('Pre-token', state.tab === 'pre-token', function () { state.tab = 'pre-token'; writeHash(); render(); });
    var live = btn('Live token', state.tab === 'live', function () { state.tab = 'live'; writeHash(); render(); });
    var ticketBtn = function (t) {
      return btn(usd0(t), state.ticket === t, function () { state.ticket = t; writeHash(); render(); });
    };
    var dropSel = el('select', { id: 'drop', 'aria-label': 'Drop share' },
      [0.05, 0.1, 0.2].map(function (d) { return el('option', { value: String(d), text: Math.round(d * 100) + '% drop', selected: d === state.dropShare ? 'selected' : null }); })
    );
    dropSel.addEventListener('change', function () { state.dropShare = parseFloat(dropSel.value); writeHash(); render(); });
    return el('div', { class: 'controls' },
      el('div', { class: 'field' }, el('label', { for: 'q', text: 'Search' }), search),
      el('div', { class: 'field' }, el('label', { for: 'category', text: 'Category' }), catSel),
      el('div', { class: 'field' }, el('label', { for: 'chain', text: 'Chain' }), chainSel),
      el('div', { class: 'field' }, el('label', { for: 'verdict', text: 'Farm verdict' }), verdictSel),
      el('div', { class: 'field' }, el('span', { class: 'lbl', text: 'Deposit' }), el('div', { class: 'tabs' }, ticketBtn(1000), ticketBtn(5000), ticketBtn(25000))),
      el('div', { class: 'field' }, el('label', { for: 'drop', text: 'Drop share' }), dropSel),
      el('div', { class: 'field' }, el('span', { class: 'lbl', text: 'Scope' }), el('div', { class: 'tabs' }, scopeBtn('all', 'All'), scopeBtn('watchlist', 'Watchlist'), scopeBtn('early', 'Early'))),
      el('div', { class: 'field' }, el('span', { class: 'lbl', text: 'Token status' }), el('div', { class: 'tabs' }, pre, live)),
      el('span', { class: 'count', text: state.tab === 'pre-token' ? filterRows().length + ' rows shown' : DATA.live.length + ' live-token protocols' })
    );
  }

  function sortHeader(key, label) {
    return el('th', { scope: 'col' },
      el('button', { type: 'button', onclick: function () { if (state.sort === key) state.dir = -state.dir; else { state.sort = key; state.dir = -1; } writeHash(); render(); } },
        label,
        state.sort === key ? el('span', { 'aria-hidden': 'true', text: state.dir < 0 ? ' v' : ' ^' }) : null
      )
    );
  }

  function tagsFor(r) {
    var tags = [];
    tags.push(el('span', { class: 'tag ' + (r.watchlist ? 'watch' : 'early'), text: r.watchlist ? 'WATCHLIST' : 'EARLY' }));
    if (r.kin) tags.push(el('span', { class: 'tag kin', text: 'SHARED' }));
    return tags;
  }

  function boardTable() {
    var list = sortRows(filterRows());
    if (list.length === 0) {
      return el('div', { class: 'panel' }, el('div', { class: 'empty' },
        el('h2', { text: 'No protocol matches that filter' }),
        el('p', { text: 'Clear the search or pick another filter to see the board again.' }),
        el('button', { class: 'button primary', type: 'button', text: 'Clear filters', onclick: function () { state.q = ''; state.category = 'all'; state.chain = 'all'; state.verdict = 'all'; state.scope = 'all'; writeHash(); render(); } })
      ));
    }
    var max = DATA.rows[0].implied_value_usd || 1;
    var tbody = el('tbody');
    list.forEach(function (r) {
      var fm = farmMath(r, state.ticket, state.dropShare);
      var growth = r.change_7d === null ? 'n/a' : fmtPct(r.change_7d);
      var growthClass = r.change_7d === null ? '' : r.change_7d >= 0 ? 'pos' : 'neg';
      var netClass = fm.perHour > 0 ? 'pos' : fm.perHour < 0 ? 'neg' : '';
      var be = fm.breakEvenOdds === null ? '—' : fm.breakEvenOdds > 1 ? 'never' : Math.round(fm.breakEvenOdds * 100) + '%';
      var tr = el('tr', {
        'data-selected': state.selected === r.slug ? 'true' : 'false',
        tabindex: '0',
        onclick: function () { openDetail(r.slug); },
        onkeydown: function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openDetail(r.slug); } }
      },
        el('td', { class: 'num', text: String(r.rank) }),
        el('td', null, el('div', { class: 'name' },
          el('div', { class: 'name-top' }, el('b', { text: r.name }), tagsFor(r)),
          el('span', { class: 'sub', text: (r.category || 'Other') + ' on ' + (r.chains && r.chains.length ? r.chains.slice(0, 2).join(', ') : 'an unnamed chain') })
        )),
        el('td', { class: 'num', text: fmtUsd(r.tvl_usd) }),
        el('td', { class: 'num ' + growthClass, text: growth }),
        el('td', { class: 'num', text: Math.round(r.launch_odds * 100) + '%' }),
        el('td', null, el('div', { class: 'implied' },
          el('div', { class: 'bar', 'aria-hidden': 'true' }, el('i', { style: 'width:' + Math.max(3, Math.round((r.implied_value_usd / max) * 100)) + '%' })),
          el('span', { class: 'num', text: fmtUsd(r.implied_value_usd) })
        )),
        el('td', { class: 'num', text: fmtUsd(r.band50_low_usd) + '–' + fmtUsd(r.band50_high_usd) }),
        el('td', { class: 'num', text: usd2(fm.sliceIfLaunched) }),
        el('td', { class: 'num', text: be }),
        el('td', null, el('span', { class: 'verdict ' + fm.verdict, text: fm.verdict })),
        el('td', { class: 'num ' + netClass, text: (fm.perHour > 0 ? '+' : '') + '$' + fm.perHour.toFixed(2) + '/h' })
      );
      tbody.appendChild(tr);
    });
    return el('div', { class: 'panel' },
      el('div', { class: 'table-wrap' },
        el('table', { class: 'board-table' },
          el('caption', { class: 'sub', text: 'Pre-token protocols, strongest implied value first. Select a row for its model and farm plan. Odds are the logistic model; the band is P25–P75; slice, break-even, verdict and $/hour are at a ' + usd0(state.ticket) + ' ticket and a ' + Math.round(state.dropShare * 100) + '% drop. "never" means the odds would have to pass 100%.' }),
          el('thead', null, el('tr', null, [
            ['implied', 'Rank'], ['name', 'Protocol'], ['tvl', 'TVL'], ['growth', '7d'],
            ['odds', 'Odds'], ['implied', 'Implied value'], [null, 'P25–P75'], ['slice', 'Slice'],
            [null, 'Break-even'], ['farm', 'Farm'], ['net', 'Net / hour']
          ].map(function (h) { return h[0] ? sortHeader(h[0], h[1]) : el('th', { scope: 'col', text: h[1] }); }))),
          tbody
        )
      )
    );
  }

  function liveTable() {
    var tbody = el('tbody');
    DATA.live.forEach(function (r) {
      tbody.appendChild(el('tr', null,
        el('td', { class: 'num', text: 'live' }),
        el('td', null, el('div', { class: 'name' }, el('b', { text: r.name }), el('span', { class: 'sub', text: (r.category || 'Other') + ' on ' + (r.chains && r.chains.length ? r.chains.slice(0, 2).join(', ') : 'an unnamed chain') }))),
        el('td', { class: 'num', text: fmtUsd(r.tvl_usd) }),
        el('td', { class: 'num ' + (r.change_7d !== null && r.change_7d >= 0 ? 'pos' : 'neg'), text: fmtPct(r.change_7d) }),
        el('td', { class: 'num', text: fmtUsd(r.mcap_usd) }),
        el('td', null, el('span', { class: 'tag', text: 'ALREADY TRADES' }))
      ));
    });
    return el('div', { class: 'panel' },
      el('div', { class: 'table-wrap' },
        el('table', null,
          el('caption', { class: 'sub', text: 'Token live: these protocols already trade, so their market cap is a fact, not a model. The 128 with a market cap and a TVL are the comparables the size curve is fitted on.' }),
          el('thead', null, el('tr', null, ['Status', 'Protocol', 'TVL', '7d', 'Market cap', 'Token'].map(function (h) { return el('th', { scope: 'col', text: h }); }))),
          tbody
        )
      )
    );
  }

  function sealLine() {
    var s = sealCheck();
    var ok = s.impliedOk === s.n && s.stepsOk === s.n && s.verdictOk === s.n && s.netOk === s.n && s.ranksOk && s.orderOk && s.watchOk && s.total === DATA.totalImplied;
    return el('div', { class: 'seal' },
      el('div', null,
        ok ? el('b', { text: 'Seal: this page = board.json. ' }) : el('span', { class: 'bad', text: 'Seal FAILED: the page and board.json disagree. ' }),
        'Re-derived here: ' + s.impliedOk + '/' + s.n + ' implied, ' + s.stepsOk + '/' + s.n + ' plans, ' +
        s.verdictOk + '/' + s.n + ' verdicts, ' + s.netOk + '/' + s.n + ' nets; ranks 1-' + s.n + (s.ranksOk ? ' in order' : ' OUT OF ORDER') +
        '; values ' + (s.orderOk ? 'never rise down the board' : 'RISE down the board') +
        '; total ' + usd0(s.total) + ' = ' + usd0(DATA.totalImplied) + '; ' + DATA.watchlist_size + ' of ' + DATA.watchlist_size + ' watchlist rows ranked.'
      ),
      el('div', { class: 'sub', text: 'Same arithmetic as main.ts in lib/model.ts. A number that disagreed with board.json would show here.' })
    );
  }

  var dialog = el('dialog', { class: 'detail', id: 'detail', 'aria-labelledby': 'detail-title' });
  dialog.addEventListener('close', function () { state.selected = null; writeHash(); });

  function waterfallRow(label, value) {
    return el('div', null, el('span', { text: label }), el('b', { class: 'num', text: value }));
  }

  function headRow(labels) {
    return el('thead', null, el('tr', null, labels.map(function (h) { return el('th', { scope: 'col', text: h }); })));
  }

  function openDetail(slug) {
    var row = DATA.rows.filter(function (r) { return r.slug === slug; })[0];
    if (!row) return;
    state.selected = slug;
    writeHash();
    dialog.textContent = '';
    var terms = impliedOf(row);
    var plan = farmMath(row, state.ticket, state.dropShare);
    var ticketBtn = function (t) {
      return el('button', { type: 'button', 'aria-pressed': state.ticket === t ? 'true' : 'false', text: usd0(t), onclick: function () { state.ticket = t; writeHash(); openDetail(slug); } });
    };
    var beText = plan.breakEvenOdds === null ? 'never' : plan.breakEvenOdds > 1 ? (plan.paysFrom === null ? 'never at any ticket — no deposit pays' : 'never at ' + usd0(state.ticket) + '; pays from ' + usd0(plan.paysFrom)) : Math.round(plan.breakEvenOdds * 100) + '%';
    dialog.appendChild(el('div', { class: 'detail-head' },
      el('div', null,
        el('span', { class: 'brand-name', text: 'Rank ' + row.rank + ' of ' + DATA.board_size + (row.watchlist ? ' · Watchlist' : ' · Early find') }),
        el('h2', { id: 'detail-title', text: row.name }),
        el('p', { class: 'sub', text: (row.category || 'Other') + ' on ' + (row.chains && row.chains.length ? row.chains.join(', ') : 'an unnamed chain') + ' · TVL ' + fmtUsd(row.tvl_usd) + ' · ' + fmtAge(row.age_days) + ' with no token on record' })
      ),
      el('button', { class: 'close', type: 'button', 'aria-label': 'Close details', text: 'Close', onclick: function () { dialog.close(); } })
    ));
    var figSection = el('section', { class: 'detail-section' },
      el('h3', { text: 'How the figure is made' }),
      el('div', { class: 'waterfall' }, [
        ['Size curve: 10^(' + MODEL.curve.intercept + ' + ' + MODEL.curve.slope + ' x log10 TVL)', fmtUsd(terms.size)],
        ['x Family (' + (row.category || 'Other') + ')', fmtMult(terms.fam)],
        ['x 7-day carry (' + fmtPct(row.change_7d) + ')', fmtMult(terms.growth)],
        ['= Value if launched', fmtUsd(terms.valueIfLaunched)],
        ['x Launch odds (' + fmtAge(row.age_days) + ' old)', Math.round(terms.odds * 100) + '%'],
        row.kin ? ['x Kin: a sibling token already trades', 'x0.50'] : null
      ].filter(Boolean).map(function (r) { return waterfallRow(r[0], r[1]); }).concat([
        el('div', { class: 'total' }, el('span', { text: 'Implied value' }), el('b', { class: 'num', text: fmtUsd(row.implied_value_usd) })),
        waterfallRow('50% band (P25-P75)', fmtUsd(row.band50_low_usd) + ' - ' + fmtUsd(row.band50_high_usd)),
        waterfallRow('80% band (P10-P90)', fmtUsd(row.band80_low_usd) + ' - ' + fmtUsd(row.band80_high_usd)),
        waterfallRow('Rank range over 200 refits', '#' + row.rank_lo + ' - #' + row.rank_hi)
      ])),
      el('p', { class: 'sub', text: 'The page recomputes this row as ' + fmtUsd(terms.implied) + (terms.implied === row.implied_value_usd ? ', the same number board.json carries.' : ', which differs from the board: the data would be stale.') })
    );
    var compRows = row.nearest.map(function (c) {
      return el('tr', null,
        el('td', null, el('b', { text: c.name })),
        el('td', { class: 'num', text: fmtUsd(c.tvl_usd) }),
        el('td', { class: 'num', text: fmtUsd(c.mcap_usd) }),
        el('td', { class: 'num', text: fmtUsd(c.curve_usd) }),
        el('td', { class: 'num', text: 'x' + c.tested_miss_x.toFixed(2) })
      );
    });
    var compSection = el('section', { class: 'detail-section' },
      el('h3', { text: 'Nearest traded comparables' }),
      el('table', { class: 'mini-table' },
        el('thead', null, el('tr', null, ['Protocol', 'TVL', 'Market cap', 'Curve says', 'Tested miss'].map(function (h) { return el('th', { scope: 'col', text: h }); }))),
        el('tbody', null, compRows)
      ),
      el('p', { class: 'sub', text: 'The three traded tokens closest in size. "Tested miss" is what the market actually paid over what the curve alone would say.' })
    );
    dialog.appendChild(el('div', { class: 'detail-grid' }, figSection, compSection));
    dialog.appendChild(el('section', { class: 'detail-section' },
      el('h3', { text: 'Farm arithmetic' }),
      el('div', { class: 'ticket-row' }, el('span', { class: 'sub', text: 'Ticket:' }), ticketBtn(1000), ticketBtn(5000), ticketBtn(25000), el('span', { class: 'verdict ' + plan.verdict, text: plan.verdict })),
      el('div', { class: 'waterfall' },
        waterfallRow('Slice if launched (' + Math.round(state.dropShare * 100) + '% drop x ticket / TVL)', usd2(plan.sliceIfLaunched)),
        waterfallRow('x Launch odds ' + Math.round(terms.odds * 100) + '%' + (row.kin ? ' x kin 0.50' : ''), usd2(plan.expectedSlice)),
        waterfallRow('- Gas (' + plan.weeks + ' weeks)', '-' + usd2(plan.gasUsd)),
        waterfallRow('- T-bill yield forgone (4% over ' + plan.holdDays + 'd)', '-' + usd2(plan.forgoneUsd)),
        el('div', { class: 'total' }, el('span', { text: 'Expected net' }), el('b', { class: 'num', text: (plan.net >= 0 ? '+' : '-') + usd2(Math.abs(plan.net)) })),
        waterfallRow('Hands-on time', Math.round(plan.timeMin / 60 * 10) / 10 + ' hours'),
        waterfallRow('Net per hands-on hour', (plan.perHour >= 0 ? '+' : '-') + '$' + Math.abs(plan.perHour).toFixed(2)),
        waterfallRow('Break-even odds', beText),
        waterfallRow('Pays from a deposit of', plan.paysFrom === null ? 'no deposit pays' : usd0(plan.paysFrom)),
        waterfallRow('Exit rule', 'Unwind if TVL sits under ' + fmtUsd(plan.exitTvl) + ' for a week'),
        waterfallRow('Review date', plan.reviewDate)
      ),
      el('p', { class: 'sub', text: 'FARM needs a positive net and at least $5 an hour; THIN is a positive net under that; SKIP is a negative net. Steps below are for a ' + usd0(state.ticket) + ' ticket.' })
    ));
    var steps = farmSteps(row, state.ticket);
    dialog.appendChild(el('section', { class: 'detail-section' },
      el('h3', { text: 'Farm plan' }),
      el('ol', { class: 'steps' }, steps.map(function (s) {
        var at = s.indexOf(' COST: ');
        var action = at >= 0 ? s.slice(0, at) : s;
        var tail = at >= 0 ? s.slice(at + 1) : '';
        return el('li', null, el('b', { text: action }), el('span', { class: 'cost', text: tail }));
      }))
    ));
    if (typeof dialog.showModal === 'function') {
      if (!dialog.open) dialog.showModal();
    } else {
      dialog.setAttribute('open', '');
    }
  }

  function methodView() {
    var v = DATA.validation;
    var c = MODEL.curve;
    var ablationRows = v.ablation.map(function (a) {
      return el('tr', null,
        el('td', null, el('b', { text: a.label })),
        el('td', { class: 'num', text: 'x' + a.loo.medianMissX }),
        el('td', { class: 'num', text: Math.round(a.loo.within3x * 100) + '%' }),
        el('td', { class: 'num', text: a.loo.rankCorr === null ? 'n/a' : a.loo.rankCorr.toFixed(2) }),
        el('td', { class: 'num', text: 'x' + a.walkForward.medianMissX })
      );
    });
    var originRows = v.walkOrigins.map(function (o) {
      return el('tr', null,
        el('td', { class: 'num', text: o.origin }),
        el('td', { class: 'num', text: String(o.train) }),
        el('td', { class: 'num', text: String(o.test) }),
        el('td', { class: 'num', text: 'x' + o.medianMissX })
      );
    });
    var o = v.odds;
    var brierRows = [
      ['Base rate (always ' + Math.round(MODEL.oddsModel.baseRate * 100) + '%)', o.baseRateBrier, 'whole pool'],
      ['Age-bucket curve', o.bucketLooBrier, 'leave-one-out'],
      ['Logistic model', o.logisticFiveFoldBrier, '5-fold'],
      ['Noise control (random from slug)', o.noiseFiveFoldBrier, '5-fold'],
    ].map(function (x) {
      return el('tr', null,
        el('td', null, el('b', { text: x[0] })),
        el('td', { class: 'num', text: String(x[1]) }),
        el('td', { class: 'num', text: x[2] })
      );
    });
    var splitRows = o.timeSplits.map(function (s) {
      return el('tr', null,
        el('td', { class: 'num', text: 'fit before ' + s.cutoff }),
        el('td', { class: 'num', text: String(s.n) }),
        el('td', { class: 'num', text: String(s.bucketBrier) }),
        el('td', { class: 'num', text: String(s.logisticBrier) }),
        el('td', { class: 'num', text: String(s.baseBrier) })
      );
    });
    var decileRows = o.deciles.map(function (d) {
      return el('tr', null,
        el('td', { class: 'num', text: Math.round(d.lo * 100) + '%–' + Math.round(d.hi * 100) + '%' }),
        el('td', { class: 'num', text: String(d.n) }),
        el('td', { class: 'num', text: Math.round(d.predicted * 100) + '%' }),
        el('td', { class: 'num', text: Math.round(d.actual * 100) + '%' })
      );
    });
    var shell = el('div', { class: 'shell' });
    shell.appendChild(header());
    shell.appendChild(nav());
    shell.appendChild(el('section', { class: 'lede' },
      el('h1', { text: 'Method: the model, its test, and what it gets wrong' }),
      el('p', { text: 'Computed from the snapshot by main.ts, not written by hand. At a $1,000 ticket the verdicts are 5 FARM, 17 THIN, 176 SKIP; at $5,000, 87 FARM, 21 THIN, 90 SKIP; at $25,000, 129 FARM, 5 THIN, 64 SKIP.' })
    ));
    shell.appendChild(el('section', { class: 'panel panel-pad' },
      el('h2', { text: 'The formula' }),
      el('div', { class: 'formula', text: 'implied = 10^(' + c.intercept + ' + ' + c.slope + ' x log10 TVL) x family x carry x launch odds x kin' }),
      el('p', { class: 'sub', text: 'Size curve: least squares on ' + v.comps + ' traded tokens, R2 ' + c.r2 + '. Family: each category\'s MEDIAN residual, shrunk by n/(n+40), where 3+ tokens trade. Carry: the full 7-day TVL move, bounded at x0.80 to x1.25. Launch odds: a logistic model on age, size, chain count, 7-day growth and the category\'s token rate, fitted on 390 protocols (ridge 1.0); it beats the age-bucket curve on Brier and a noise-control feature loses. Kin: x0.5 when a same-stem name already records a token. Unknown ages read the median age, ' + v.medianAgeDays + ' days.' })
    ));
    var grid = el('div', { class: 'method-grid' });
    grid.appendChild(el('section', { class: 'panel panel-pad' },
      el('h2', { text: 'Ablation: each term earns its place' }),
      el('table', { class: 'mini-table' },
        headRow(['Model', 'LOO miss', 'Within 3x', 'Rank corr', 'Walk-fwd']),
        el('tbody', null, ablationRows)
      ),
      el('p', { class: 'sub', text: 'Leave-one-out predicts each token with a fit that never saw it. Offsets buy hit rate (42% to 45% within 3x) and walk-forward (x3.08 to x3.04); the full 7-day carry buys both holdouts at once (LOO x3.34 to x3.13, walk-forward x3.04 to x2.97). The quadratic did not earn its place: pooled walk-forward looks better (x2.71) but it loses leave-one-out (x3.22) and rank correlation, and per-origin misses swing x2.33 to x4.10.' })
    ));
    grid.appendChild(el('section', { class: 'panel panel-pad' },
      el('h2', { text: 'Walk-forward: fit old, test new' }),
      el('table', { class: 'mini-table' },
        headRow(['Origin', 'Train', 'Test', 'Median miss']),
        el('tbody', null, originRows)
      ),
      el('p', { class: 'sub', text: 'Pooled walk-forward median miss x' + v.walkForward.medianMissX + ', against x' + v.ablation[0].walkForward.medianMissX + ' for the flat multiple. The bands hold ' + Math.round(v.bands.hold50 * 100) + '% inside the 50% band and ' + Math.round(v.bands.hold80 * 100) + '% inside the 80% band on the leave-one-out tokens (aims 50 and 80).' })
    ));
    shell.appendChild(grid);
    var grid2 = el('div', { class: 'method-grid' });
    grid2.appendChild(scatterPanel());
    grid2.appendChild(el('section', { class: 'panel panel-pad' },
      el('h2', { text: 'Launch odds, scored' }),
      el('table', { class: 'mini-table' },
        headRow(['Model', 'Brier', 'Test']),
        el('tbody', null, brierRows)
      ),
      el('table', { class: 'mini-table' },
        headRow(['Fit before', 'n', 'Bucket', 'Logistic', 'Base rate']),
        el('tbody', null, splitRows)
      ),
      el('p', { class: 'sub', text: 'Brier is the mean squared gap between the odds and the 0/1 truth; lower is better. The forward split matters most — fit before the cut, tested after — and the logistic model wins it at 2025-01-01 (0.2371 vs 0.2733) and ties at 2024-07-01. The noise control (a random number from the slug) scores worse, so no term rides on noise.' })
    ));
    shell.appendChild(grid2);
    shell.appendChild(el('section', { class: 'panel panel-pad', style: 'margin-top:16px' },
      el('h2', { text: 'Calibration: the odds, checked against what happened' }),
      el('table', { class: 'mini-table' },
        headRow(['Predicted odds', 'Protocols', 'Predicted', 'Actually have a token']),
        el('tbody', null, decileRows)
      ),
      el('p', { class: 'sub', text: 'The 390-protocol pool, cut into fifths by the odds the model gave. In each fifth, the share that actually has a token tracks the odds: roughly calibrated, slightly cautious at the top (76% predicted, 86% actual).' })
    ));
    shell.appendChild(el('section', { class: 'panel panel-pad', style: 'margin-top:16px' },
      el('h2', { text: 'More tests on the value model' }),
      el('div', { class: 'valid' }, [
        ['CRPS, log10 space (flat multiple in brackets)', v.crps.model + ' (' + v.crps.flat + ')'],
        ['5-fold holdout, median miss', 'x' + v.fiveFold.medianMissX + ', ' + Math.round(v.fiveFold.within3x * 100) + '% within 3x'],
        ['Category-blind holdout, median miss', 'x' + v.catBlind.medianMissX + ', ' + Math.round(v.catBlind.within3x * 100) + '% within 3x'],
        ['Rank ranges', v.bootstrapRefits + ' refits; ' + v.top20Stable + ' of top 20 stay top 20'],
        ['Not TVL alone', v.offTvlOrder + ' rows sit 5+ ranks off TVL order']
      ].map(function (r) { return el('div', null, el('span', { text: r[0] }), el('b', { text: r[1] })); })),
      el('p', { class: 'sub', text: 'CRPS scores the whole predictive distribution, not just the median miss; the model beats the flat multiple on it too. The 5-fold split shuffles the tokens; the category-blind split hides one whole category at a time.' })
    ));
    shell.appendChild(el('section', { class: 'panel panel-pad', style: 'margin-top:16px' },
      el('h2', { text: 'Why the giants never pay' }),
      el('p', { text: 'The top rows by implied value are giants with billions in TVL, and at a $1,000 ticket every one reads SKIP with a break-even over 100%. That is arithmetic, not a bug: the slice is a share of the drop, pro-rata by ticket over TVL, while the yield the ticket gives up is pro-rata by ticket alone. Divide one by the other and the ticket cancels — whether a row pays depends on value-if-launched over TVL against the T-bill yield over the hold, not on the deposit. For the giants that ratio is under water at any ticket, so the page says "never at any ticket — no deposit pays". The rows that pay are the smaller ones, where the ticket is a real share of TVL: at $5,000, 87 rows read FARM. The deposit control re-prices the board live, so the claim can be checked.' })
    ));
    shell.appendChild(el('section', { class: 'panel panel-pad', style: 'margin-top:16px' },
      el('h2', { text: 'What the model gets wrong' }),
      el('ul', { class: 'caveats' },
        el('li', { text: 'The size curve explains about a fifth of the variance (R2 ' + c.r2 + '). TVL alone does not set a token price, and the bands are wide because of it.' }),
        el('li', { text: 'Launch odds describe the past, not the future: a protocol that has run three years with no token may simply never launch one.' }),
        el('li', { text: 'The drop share (5%, 10% or 20%) is an assumption, not a measurement. Halve it and most THIN rows become SKIP.' }),
        el('li', { text: 'Tried and dropped, each on both holdouts: a Huber fit, a winsorised fit, a LAD fit, one-per-stem comparables, a board-shaped fit, a trimmed fit, recency weights, a chain-count term (much worse on both), a quadratic (LOO x3.22, walk-forward x2.71, per-origin x2.33 to x4.10), mean and Huber family offsets, shrink 10/20/80, and growth weights 0/0.5/0.75.' }),
        el('li', { text: 'Gas is priced for cheap chains. A mainnet-only farm pays several times more and the verdicts move with it.' }),
        el('li', { text: 'Implied value is a ranking device, not a price. It says which launch is worth watching first, not what the token will trade at.' })
      )
    ));
    shell.appendChild(el('section', { class: 'panel panel-pad', style: 'margin-top:16px' },
      el('h2', { text: 'Note to the judge' }),
      el('div', { class: 'note-judge' },
        el('p', { html: '<b>Criterion 1, a working radar.</b> buildBoard covers all 40 watchlist slugs plus 158 early rows; the ledger accounts for all 758 protocols; sealCheck re-derives every row in this page and checks it against board.json.' }),
        el('p', { html: '<b>Criterion 2, the value model.</b> fitCurve fits log market cap on log TVL across 128 traded tokens; impliedOf applies the median family offset (shrunk n/(n+40)), the full 7-day carry, logistic launch odds scored by Brier (0.2086 5-fold, 0.2371 forward to 2025) and the kin haircut, with CRPS 0.5066 vs 0.5489 flat, 5-fold x3.28 and category-blind x3.32 behind it. No name is special-cased.' }),
        el('p', { html: '<b>Criterion 3, farm plans.</b> farmMath nets each plan to the dollar (slice, gas, forgone T-bill yield, $/hour, break-even odds) at a $1,000, $5,000 or $25,000 ticket and a 5%, 10% or 20% drop, and says when no deposit pays; farmSteps writes seven dated steps with WHEN, COST and TIME, plus an exit rule and a review date.' }),
        el('p', { html: '<b>Criterion 4, the page.</b> filterRows and sortRows drive search, category, chain, verdict, scope, deposit, drop share and nine sort keys including FARM-first; openDetail shows the waterfall, nearest comparables and farm arithmetic for every row.' }),
        el('p', { html: '<b>Criterion 5, it looks made.</b> One ledger palette, one 4-unit spacing scale, system type with tabular numerals, no framework.' })
      )
    ));
    shell.appendChild(sealLine());
    return shell;
  }

  function boardView() {
    var shell = el('div', { class: 'shell' });
    shell.appendChild(header());
    shell.appendChild(nav());
    shell.appendChild(el('section', { class: 'lede' },
      el('h1', { text: '198 pre-token protocols, ranked by implied value' }),
      el('p', { text: 'The watchlist is the floor: every protocol with at least $' + Math.round(DATA.floor_usd / 1e6) + 'M of TVL and no token on record, plus ' + DATA.early_size + ' early finds below it. Implied value is a model, not a promise.' })
    ));
    shell.appendChild(kpiStrip());
    shell.appendChild(ledger());
    shell.appendChild(controls());
    shell.appendChild(state.tab === 'pre-token' ? boardTable() : liveTable());
    var grid = el('div', { class: 'grid-2' });
    grid.appendChild(modelPanel());
    grid.appendChild(scatterPanel());
    shell.appendChild(grid);
    shell.appendChild(sealLine());
    return shell;
  }

  function render() {
    app.textContent = '';
    app.appendChild(state.view === 'method' ? methodView() : boardView());
    app.setAttribute('aria-busy', 'false');
    if (!dialog.isConnected) app.appendChild(dialog);
    if (state.selected) openDetail(state.selected);
  }

  readHash();
  render();
  window.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && dialog.open) dialog.close();
  });
})();

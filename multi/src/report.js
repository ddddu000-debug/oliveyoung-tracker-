// 무신사 · 올리브영 글로벌 랭킹 대시보드 페이지 생성
// rk_snapshots 를 읽어 플랫폼별 정적 HTML(musinsa.html / global.html)을 만든다.
// 국내 대시보드(src/report.js)와 같은 디자인·구성을 따르되, 기존 파일/테이블은 건드리지 않는다.
//
//   node src/report.js                       # Supabase 에서 읽어 site/ 에 생성
//   node src/report.js --out=../site          # 출력 폴더 지정
//   node src/report.js --from-json=rows.json  # (로컬 미리보기) DB 대신 JSON 배열 사용
const fs = require('fs');
const path = require('path');

const args = Object.fromEntries(process.argv.slice(2).map(a => {
  const [k, v] = a.replace(/^--/, '').split('=');
  return [k, v ?? true];
}));
const OUT_DIR = path.resolve(args.out || process.env.MULTI_PAGES_DIR || 'site');

// ── 플랫폼 정의 ────────────────────────────────────────────────────────────
const PLATFORMS = [
  {
    key: 'musinsa', file: 'musinsa.html', icon: '🛒', name: '무신사 뷰티 랭킹', short: '무신사',
    sub: '일간 판매 랭킹 TOP100',
    cats: [['skincare', '스킨케어'], ['mask', '마스크팩'], ['cleanser', '클렌징/필링']],
    lang: 'ko',
  },
  {
    key: 'oy_global', file: 'global.html', icon: '🌏', name: '올리브영 글로벌 랭킹', short: '글로벌',
    sub: 'Best Seller · Top Orders TOP100 (USD)',
    cats: [['skincare', '스킨케어'], ['body', '바디'], ['mask', '마스크팩']],
    lang: 'en',
  },
];
const NAV = [
  { href: 'index.html', label: '국내 올리브영' },
  ...PLATFORMS.map(p => ({ href: p.file, label: p.short, key: p.key })),
];

// ── 키워드 사전 (상품명 부분일치) ──────────────────────────────────────────
const KW_LEX = {
  ko: {
    '제품': ['토너','스킨','세럼','앰플','크림','로션','에센스','미스트','오일','밤','클렌징','폼','클렌저','젤',
      '스크럽','필링','마스크','팩','패드','선크림','선스틱','선세럼','선쿠션','쿠션','패치','워터','리무버','버블','파우더'],
    '성분': ['PDRN','시카','콜라겐','히알루론','레티놀','나이아신아마이드','세라마이드','판테놀','어성초','병풀','마데카',
      '펩타이드','비타민','살리실산','스쿠알란','티트리','녹차','프로폴리스','달팽이','쑥','알로에','아데노신',
      '프로바이오','쌀','캐모마일','자작나무','아줄렌','바쿠치올','글루타치온','엑소좀'],
    '효능': ['진정','수분','보습','모공','미백','주름','탄력','리페어','쿨링','각질','트러블','재생','톤업','영양',
      '민감','저자극','약산성','흔적','홍조','촉촉','딥클렌징','광채','글로우','리프팅','브라이트닝','장벽','피지','블랙헤드'],
    '마케팅': ['기획','한정','대용량','증정','단독','1+1','세트','에디션','리필','더블','듀오','특가','NEW','콜라보',
      '패키지','미니','키트','증량','무신사','신상','리뉴얼','선물','베스트'],
  },
  en: {
    '제품': ['toner','serum','ampoule','cream','lotion','essence','mist','oil','balm','cleanser','foam','gel','scrub',
      'peeling','mask','sheet','pad','sunscreen','sun stick','sun cream','cushion','patch','body wash','body lotion',
      'shampoo','lip','powder','water'],
    '성분': ['pdrn','centella','cica','collagen','hyaluronic','retinol','niacinamide','ceramide','panthenol','heartleaf',
      'mugwort','snail','propolis','rice','peptide','vitamin','salicylic','tea tree','green tea','madeca','probiotic',
      'birch','aloe','bakuchiol','azulene','glutathione','exosome','houttuynia','ginseng'],
    '효능': ['hydrat*','moistur*','sooth*','calm*','pore*','bright*','whiten*','anti-aging','wrinkle*','firm*','lifting','glow*',
      'exfoliat*','acne','blemish','barrier','repair*','sensitive','gentle','deep clean*','sebum','tone-up','tone up','dewy','cooling'],
    '마케팅': ['set','duo','special','limited','edition','value','jumbo','big size','mini','refill','bundle','1+1',
      'gift','collab','new','best','kit','double','trio'],
  },
};
const KW_TYPES = ['제품', '성분', '효능', '마케팅'];

// 키워드 → 매처. 한국어는 부분일치(국내 대시보드와 동일),
// 영어는 단어 경계 일치('tone'이 'toner'에 걸리지 않게). 끝에 * 가 붙은 건 어간 일치(hydrat* → hydrating, hydration).
function makeMatcher(lang, word) {
  const stem = word.endsWith('*');
  const w = word.replace(/\*$/, '').toLowerCase();
  if (lang !== 'en') return { label: w, test: n => n.includes(w) };
  const re = new RegExp('(^|[^a-z0-9])' + w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + (stem ? '' : '(?![a-z0-9])'));
  return { label: w, test: n => re.test(n) };
}

// ── 데이터 읽기 ─────────────────────────────────────────────────────────────
const COLS = 'snapshot_date,platform,category,rank,product_id,brand_name,product_name,currency,list_price,sale_price,discount_rate,rating,review_count,badges';

async function fetchPlatformRows(platform) {
  const { db } = require('./lib/db');
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db().from('rk_snapshots').select(COLS)
      .eq('platform', platform)
      .order('snapshot_date').order('category').order('rank')
      .range(from, from + 999);
    if (error) throw new Error(`rk_snapshots 조회 실패: ${error.message}`);
    rows.push(...data);
    if (data.length < 1000) break;
  }
  return rows;
}

// ── 유틸 ────────────────────────────────────────────────────────────────────
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const json = v => JSON.stringify(v).replace(/</g, '\\u003c');   // <script> 안에 안전하게 삽입
const normBrand = b => (b || '').replace(/\s+/g, '').toLowerCase();

// ── 집계 ────────────────────────────────────────────────────────────────────
function aggregate(P, rows) {
  const categories = P.cats.map(c => c[0]).filter(c => rows.some(r => r.category === c));
  const catLabels = Object.fromEntries(P.cats);
  const allDates = [...new Set(rows.map(r => r.snapshot_date))].sort();
  const latestDate = allDates[allDates.length - 1];
  const currency = rows.find(r => r.currency)?.currency || 'KRW';

  // 카테고리 × 날짜 → 순위순 목록
  const byCatDate = {};
  categories.forEach(c => { byCatDate[c] = {}; });
  rows.forEach(r => {
    if (!byCatDate[r.category]) return;
    (byCatDate[r.category][r.snapshot_date] ||= []).push(r);
  });
  Object.values(byCatDate).forEach(m => Object.values(m).forEach(a => a.sort((x, y) => x.rank - y.rank)));

  // 카테고리별: 최신일 / 직전 수집일 / 오늘 변동
  const catInfo = {};
  categories.forEach(cat => {
    const dates = Object.keys(byCatDate[cat]).sort();
    const today = dates[dates.length - 1];
    const prev = dates[dates.length - 2] || null;
    const prevRank = new Map((prev ? byCatDate[cat][prev] : []).map(p => [p.product_id, p.rank]));
    const seenBefore = new Set();
    dates.slice(0, -1).forEach(d => byCatDate[cat][d].forEach(p => seenBefore.add(p.product_id)));
    const todayIds = new Set();

    const items = (byCatDate[cat][today] || []).map(p => {
      todayIds.add(p.product_id);
      const pr = prevRank.get(p.product_id);
      return {
        ...p,
        prev_rank: pr ?? null,
        rank_change: pr != null ? pr - p.rank : null,
        status: !prev ? '' : pr != null ? '' : seenBefore.has(p.product_id) ? 'RE' : 'NEW',
      };
    });
    const exits = (prev ? byCatDate[cat][prev] : []).filter(p => !todayIds.has(p.product_id));

    // 오늘 TOP100 브랜드 점유 (상품 수)
    const share = {};
    items.forEach(p => {
      const k = normBrand(p.brand_name);
      if (!k) return;
      (share[k] ||= { name: p.brand_name, count: 0, best: p.rank }).count++;
    });

    catInfo[cat] = {
      today, prev, dates, items, exits,
      risers: items.filter(p => p.rank_change > 0).sort((a, b) => b.rank_change - a.rank_change).slice(0, 10),
      newcomers: items.filter(p => p.status).slice(0, 15),
      brandShare: Object.values(share).sort((a, b) => b.count - a.count || a.best - b.best).slice(0, 10),
    };
  });

  // 브랜드 히스토리: 날짜별 최고 순위·가격·TOP100 상품 수
  const brandHistory = {};
  categories.forEach(cat => {
    brandHistory[cat] = {};
    Object.entries(byCatDate[cat]).forEach(([d, list]) => list.forEach(p => {
      if (!p.brand_name) return;
      const h = (brandHistory[cat][p.brand_name] ||= {});
      const cur = h[d];
      if (!cur) h[d] = { rank: p.rank, price: p.sale_price != null ? +p.sale_price : null, n: 1 };
      else {
        cur.n++;
        if (p.rank < cur.rank) { cur.rank = p.rank; cur.price = p.sale_price != null ? +p.sale_price : cur.price; }
      }
    }));
  });

  // 상품별 날짜 데이터 (키워드 검색·기간 슬라이서용)
  const productMap = {};
  rows.forEach(r => {
    if (!byCatDate[r.category]) return;
    const k = r.category + '|' + r.product_id;
    const e = (productMap[k] ||= { c: r.category, b: r.brand_name, n: r.product_name, id: r.product_id, d: {} });
    e.n = r.product_name || e.n;
    e.d[r.snapshot_date] = [r.rank, r.sale_price != null ? +r.sale_price : null];
  });
  const products = Object.values(productMap);

  // 키워드 인사이트: 월 × 카테고리 × 유형, 해당 월 등장 고유 상품 중 키워드 포함 상품 수
  const lex = Object.fromEntries(KW_TYPES.map(t => [t, KW_LEX[P.lang][t].map(w => makeMatcher(P.lang, w))]));
  const months = [...new Set(allDates.map(d => d.slice(0, 7)))].sort();
  const keywordByMonth = {};
  months.forEach(m => {
    keywordByMonth[m] = {};
    categories.forEach(cat => {
      const names = new Set();
      Object.entries(byCatDate[cat]).forEach(([d, list]) => {
        if (d.slice(0, 7) === m) list.forEach(p => p.product_name && names.add(p.product_name.toLowerCase()));
      });
      const arr = [...names];
      keywordByMonth[m][cat] = Object.fromEntries(KW_TYPES.map(t => [t, lex[t]
        .map(m => ({ w: m.label, n: arr.filter(m.test).length }))
        .filter(x => x.n > 0).sort((a, b) => b.n - a.n).slice(0, 8)]));
    });
  });

  return { categories, catLabels, allDates, latestDate, currency, byCatDate, catInfo, brandHistory, products, keywordByMonth, months };
}

// ── HTML ────────────────────────────────────────────────────────────────────
function buildHtml(P, A) {
  const { categories, catLabels, allDates, latestDate, currency, catInfo, brandHistory, products, keywordByMonth, months } = A;
  const fmtPrice = v => v == null ? '-' : currency === 'USD' ? '$' + (+v).toFixed(2) : Math.round(+v).toLocaleString('ko-KR') + '원';
  const rankBadge = r => `<span class="rb ${r === 1 ? 'r1' : r === 2 ? 'r2' : r === 3 ? 'r3' : 'rn'}">${r}</span>`;
  const changeCell = p => p.status === 'NEW' ? '<span class="tag t-first">NEW</span>'
    : p.status === 'RE' ? '<span class="tag t-re">재진입</span>'
    : p.rank_change > 0 ? `<span class="up">▲${p.rank_change}</span>`
    : p.rank_change < 0 ? `<span class="dn">▼${-p.rank_change}</span>` : '<span style="color:#6B756F;">–</span>';
  const badgeTags = b => (Array.isArray(b) ? b : []).slice(0, 4).map(x => `<span class="tag t-other">${esc(x)}</span>`).join('');
  const brandLink = (cat, b) => b ? `<a href="#" class="brand-link" data-cat="${cat}" data-brand="${esc(b)}" onclick="selectBrand(this.dataset.cat,this.dataset.brand);return false;">${esc(b)}</a>` : '-';
  const rating = p => p.rating != null ? `★${(+p.rating).toFixed(1)}${p.review_count != null ? ` <span>(${(+p.review_count).toLocaleString()})</span>` : ''}` : '-';
  const kwMonthLatest = months[months.length - 1] || '';
  const colors = ['#1F6F4A', '#2F6FDB', '#F2622E', '#8B5CF6', '#0E9F9E', '#C99700', '#DB2777', '#64748B', '#7FB800', '#9A3412'];

  // TOP10 브랜드 순위 추이 (최근 14 수집일)
  const rankCharts = {};
  categories.forEach(cat => {
    const recent = catInfo[cat].dates.slice(-14);
    const brands = [...new Set(catInfo[cat].items.slice(0, 10).map(p => p.brand_name).filter(Boolean))];
    rankCharts[cat] = {
      labels: recent,
      datasets: brands.map((b, i) => ({
        label: b, data: recent.map(d => brandHistory[cat][b]?.[d]?.rank ?? null),
        borderColor: colors[i % colors.length], backgroundColor: colors[i % colors.length],
        borderWidth: 2, tension: 0.3, spanGaps: true, pointRadius: 3, pointHoverRadius: 5,
      })),
    };
  });

  const brandNamesByCat = Object.fromEntries(categories.map(c => [c, Object.keys(brandHistory[c]).sort((a, b) => a.localeCompare(b, 'ko'))]));
  const todayByCat = Object.fromEntries(categories.map(c => [c, catInfo[c].items.map(p => ({
    r: p.rank, b: p.brand_name, n: p.product_name, lp: p.list_price, sp: p.sale_price, dr: p.discount_rate,
    rt: p.rating, rv: p.review_count,
  }))]));

  return `<!DOCTYPE html>
<html lang="ko">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(P.name)} 대시보드</title>
<script src="https://cdn.jsdelivr.net/npm/chart.js@4.4.0/dist/chart.umd.min.js"></script>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&family=Noto+Sans+KR:wght@400;500;700;800&display=swap" rel="stylesheet">
<style>
:root{--hd:#0F3D2A;--pri:#1F6F4A;--lime:#C6E86B;--ink:#14201A;--ink2:#4A5650;--ink3:#6B756F;
  --line:#E4E8E3;--line2:#EEF1ED;--bg:#F5F6F3;--sub:#F7F8F6;--chip:#F1F3EF;--sale:#D93F26;--down:#2F6FDB;}
*{box-sizing:border-box;margin:0;padding:0;}
body{font-family:'Inter','Noto Sans KR','Apple SD Gothic Neo',sans-serif;background:var(--bg);color:var(--ink);
  -webkit-font-smoothing:antialiased;}
td,.num{font-variant-numeric:tabular-nums;}
a{color:var(--pri);}

/* 헤더 */
header{background:var(--hd);color:#fff;}
.hd-in{max-width:1360px;margin:0 auto;padding:18px 32px;display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap;}
.hd-brand{display:flex;align-items:center;gap:14px;}
.hd-logo{width:40px;height:40px;border-radius:12px;background:var(--lime);display:flex;align-items:center;justify-content:center;flex:none;}
header h1{font-size:20px;font-weight:800;letter-spacing:-.02em;}
.hd-meta{display:flex;gap:14px;flex-wrap:wrap;font-size:12.5px;color:#B9CFC3;margin-top:4px;}
.hd-meta b{color:#fff;font-weight:600;}
.hd-nav{display:flex;align-items:center;gap:10px;flex-wrap:wrap;}
.seg{display:flex;padding:4px;border-radius:12px;background:rgba(255,255,255,.08);gap:2px;}
.seg a{padding:8px 14px;border-radius:9px;color:#DCE8E1;font-size:13px;text-decoration:none;white-space:nowrap;}
.seg a.on{background:#fff;color:var(--hd);font-weight:700;}
.seg a:hover:not(.on){color:#fff;}
.hd-btn{display:inline-flex;align-items:center;gap:6px;padding:9px 14px;border-radius:10px;border:1px solid rgba(255,255,255,.28);
  color:#fff;font-size:13px;font-weight:600;text-decoration:none;white-space:nowrap;}

/* 카테고리 탭 */
.tabbar{background:#fff;border-bottom:1px solid var(--line);position:sticky;top:0;z-index:100;}
.cat-tabs{max-width:1360px;margin:0 auto;padding:0 32px;display:flex;align-items:center;gap:4px;overflow-x:auto;scrollbar-width:none;}
.cat-tabs::-webkit-scrollbar{display:none;}
.cat-tab{flex:none;background:none;border:0;border-bottom:2px solid transparent;padding:16px 12px 14px;font:inherit;
  font-size:14px;color:var(--ink2);cursor:pointer;white-space:nowrap;}
.cat-tab.active{color:var(--hd);font-weight:800;border-bottom-color:var(--hd);}
.cat-tab:hover:not(.active){color:var(--ink);}
.tab-sep{width:1px;height:20px;background:var(--line);margin:0 8px;flex:none;}
.wrap{max-width:1360px;margin:0 auto;padding:24px 32px 48px;}

/* 카드 */
.card{background:#fff;border:1px solid var(--line);border-radius:16px;padding:20px 24px;margin-bottom:20px;}
.card h2{font-size:17px;font-weight:800;color:var(--ink);margin-bottom:16px;letter-spacing:-.01em;}
.card h2 .sub{font-weight:400;font-size:12.5px;color:var(--ink3);margin-left:6px;letter-spacing:0;}
.card.flush{padding:0;overflow:hidden;}
.card.flush > h2{padding:20px 24px 0;margin-bottom:14px;}
/* TOP10/100 토글: 11위 이후 행은 기본 숨김(전체 탭=TOP10), 개별 카테고리 탭에서만 표시(TOP100) */
tr.rank-rest{display:none;}
body.show-rest tr.rank-rest{display:table-row;}

/* 오늘의 변화 요약 */
.sec-h{display:flex;align-items:baseline;gap:8px;margin:4px 2px 10px;font-size:15px;font-weight:800;}
.sec-h span{font-weight:500;font-size:13px;color:var(--ink3);}
.kpi-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:16px;margin-bottom:20px;}
.kpi{background:#fff;border:1px solid var(--line);border-radius:16px;padding:18px 20px;display:flex;flex-direction:column;gap:8px;}
.kpi-l{font-size:13px;font-weight:600;color:var(--ink2);}
.kpi-v{font-size:30px;font-weight:800;letter-spacing:-.03em;color:var(--ink);font-variant-numeric:tabular-nums;}
.kpi-v small{font-size:14px;font-weight:600;color:var(--ink2);margin-left:4px;letter-spacing:0;}
.kpi-v.up{color:var(--sale);}
.kpi-s{font-size:12.5px;color:var(--ink3);border-top:1px solid var(--line2);padding-top:8px;}

/* 이벤트 이력 */
.ev-summary{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:12px;}
.ev-stat{display:flex;flex-direction:column;align-items:flex-start;gap:8px;background:#fff;border:1px solid var(--line);
  border-radius:14px;padding:16px 18px;}
.ev-stat b{font-size:28px;font-weight:800;color:var(--ink);letter-spacing:-.03em;font-variant-numeric:tabular-nums;}
.ev-stat .ev-u{font-size:12.5px;color:var(--ink3);}
.ev-lbl{font-size:12.5px;font-weight:700;padding:4px 10px;border-radius:6px;}
.ev-otuk .ev-lbl{background:#FFEDE3;color:#C2410C;}
.ev-olyoung .ev-lbl{background:#FFF3CC;color:#7A5600;}
.ev-collab .ev-lbl{background:#F0EAFF;color:#5B33B0;}
.ev-model .ev-lbl{background:#E6EFFF;color:#1D55B0;}
.ev-summary-row{cursor:pointer;padding:12px 16px;background:var(--sub);border:1px solid var(--line);border-radius:10px;
  list-style:none;display:flex;justify-content:space-between;align-items:center;font-weight:800;color:var(--ink);font-size:14px;}
.ev-summary-row::-webkit-details-marker{display:none;}
details[open] > .ev-summary-row{background:#fff;}

/* 키워드 인사이트 */
.kw-month-bar{display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin:0 2px 12px;font-size:13px;color:var(--ink2);font-weight:600;}
.kw-month-bar b{font-size:15px;font-weight:800;color:var(--ink);margin-right:4px;}
.kw-month-bar select{padding:7px 10px;border-radius:8px;border:1px solid #D5DBD4;background:#fff;
  font:inherit;font-size:13px;font-weight:600;color:var(--ink);cursor:pointer;}
.kw-month-bar .kw-hint{font-weight:400;font-size:12.5px;color:var(--ink3);margin-left:auto;}
.kw-types{display:grid;grid-template-columns:repeat(4,1fr);gap:24px;}
@media(max-width:900px){.kw-types{grid-template-columns:1fr 1fr;gap:18px;}}
.kw-type-h{display:flex;align-items:center;gap:8px;font-size:13px;font-weight:700;color:var(--ink);margin-bottom:10px;}
.kw-type-h::before{content:'';width:8px;height:8px;border-radius:3px;background:currentColor;}
.kw-t-prod{color:#1F6F4A;}.kw-t-ingr{color:#2F6FDB;}.kw-t-effi{color:#BE185D;}.kw-t-mkt{color:#C2410C;}
.kw-type-h span{color:var(--ink);}
.kw-chip{display:inline-flex;align-items:center;gap:6px;background:var(--bg);border-radius:999px;padding:5px 11px;
  margin:0 6px 6px 0;font-size:13px;color:var(--ink);white-space:nowrap;}
.kw-chip b{font-weight:800;font-variant-numeric:tabular-nums;}
.kw-prod .kw-chip b{color:#1F6F4A;}.kw-ingr .kw-chip b{color:#2F6FDB;}.kw-effi .kw-chip b{color:#BE185D;}.kw-mkt .kw-chip b{color:#C2410C;}
.grid2{display:grid;grid-template-columns:1fr 1fr;gap:20px;}
.grid3{display:grid;grid-template-columns:repeat(3,1fr);gap:14px;margin-bottom:18px;}
.full{grid-column:1/-1;}

/* 통계 박스 */
.stat{text-align:center;padding:14px;border-radius:12px;}
.stat .n{font-size:28px;font-weight:800;}
.stat .l{font-size:12px;color:var(--ink2);margin-top:3px;}
.s-green{background:#E5F3EA;color:var(--hd);}
.s-blue{background:#E6EFFF;color:#1D55B0;}
.s-orange{background:#FFEDE3;color:#C2410C;}
.s-pink{background:#FCE7F0;color:#A3174F;}

/* 오특 배너 */
.otuk-banner{background:#FFEDE3;color:#7C2D12;border-radius:14px;padding:14px 20px;margin-bottom:18px;display:flex;align-items:center;gap:12px;}
.otuk-banner .ico{font-size:24px;}
.otuk-banner h3{font-size:15px;font-weight:800;}
.otuk-banner p{font-size:12.5px;}

/* 테이블 */
table{width:100%;border-collapse:collapse;font-size:14px;}
th{background:var(--sub);padding:10px 12px;text-align:left;font-size:12px;font-weight:600;color:var(--ink3);
  border-top:1px solid var(--line);border-bottom:1px solid var(--line);white-space:nowrap;}
td{padding:11px 12px;border-bottom:1px solid var(--line2);vertical-align:middle;}
tr:last-child td{border-bottom:none;}
tbody tr:hover td{background:#F7FAF6;}
.rb{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;border-radius:8px;
  font-size:13px;font-weight:800;background:var(--chip);color:var(--ink2);font-variant-numeric:tabular-nums;}
.r1,.r2,.r3{background:var(--hd);color:#fff;}
.up{color:var(--sale);font-weight:700;}.dn{color:var(--down);font-weight:700;}
.tag{display:inline-block;white-space:nowrap;padding:2px 8px;border-radius:999px;font-size:12px;font-weight:600;
  margin:1px 3px 1px 0;border:1px solid #D5DBD4;color:var(--ink2);background:#fff;}
.t-sale{color:var(--sale);border-color:#F2B8AC;}
.t-coupon{color:#7A5600;border-color:#EBCB72;}
.t-otuk{background:#FFEDE3;color:#C2410C;border-color:transparent;font-weight:700;}
.t-today{background:#E5F3EA;color:var(--pri);border-color:transparent;}
.t-other{}
.price-dn{color:var(--sale);}.price-up{color:var(--down);}
.otuk-dot{display:inline-block;width:8px;height:8px;background:#F2622E;border-radius:50%;margin-right:4px;}
.t-first{background:#E6EFFF;color:#1D55B0;border-color:transparent;font-weight:700;}
.t-exit{background:#FCE7F0;color:#A3174F;border-color:transparent;}
/* 오늘 TOP 표 */
.top-tbl{table-layout:fixed;min-width:760px;}
.top-tbl th:first-child,.top-tbl td:first-child{padding-left:24px;}
.top-tbl th:last-child,.top-tbl td:last-child{padding-right:24px;}
.p-cell{overflow:hidden;}
.p-top{display:flex;align-items:center;gap:6px;flex-wrap:wrap;}
.p-brand{font-size:13px;font-weight:700;color:var(--pri);text-decoration:none;}
.p-brand:hover{text-decoration:underline;}
.p-name{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-size:14px;color:var(--ink);margin-top:4px;}
.ptag{font-size:11.5px;font-weight:700;padding:2px 8px;border-radius:6px;background:var(--chip);color:var(--ink2);white-space:nowrap;}
.ptag-pick{background:#FFF3CC;color:#7A5600;}
.ptag-model{background:#E6EFFF;color:#1D55B0;}
.ptag-deal{background:#FFEDE3;color:#C2410C;}
.ptag-ed{background:#F0EAFF;color:#5B33B0;}
.c-price{text-align:right;font-weight:700;white-space:nowrap;}
.c-price small{font-size:12px;font-weight:500;color:var(--ink3);}
.c-disc{text-align:right;font-weight:800;color:var(--sale);white-space:nowrap;}
.th-r{text-align:right;}

/* 브랜드 분석 */
.brand-select-area{display:flex;gap:10px;align-items:center;margin-bottom:16px;flex-wrap:wrap;}
.brand-select-area select{padding:8px 12px;border-radius:8px;border:1px solid #D5DBD4;background:#fff;
  font:inherit;font-size:13px;min-width:200px;cursor:pointer;color:var(--ink);}
.brand-select-area select:focus{outline:2px solid var(--pri);outline-offset:1px;}
.brand-detail{display:none;}
.brand-detail.show{display:block;}
.chart-wrap{height:280px;position:relative;}
.chart-wrap2{height:220px;position:relative;}
.no-data{color:var(--ink3);font-size:13px;padding:30px 0;text-align:center;}
.cap{font-size:12.5px;color:var(--ink3);margin-bottom:8px;}

/* 날짜 탭 */
.date-nav{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:14px;}
.date-btn{padding:6px 13px;border:1px solid #D5DBD4;border-radius:999px;font:inherit;font-size:12.5px;cursor:pointer;background:#fff;color:var(--ink2);}
.date-btn.active{background:var(--ink);color:#fff;border-color:var(--ink);}
.date-btn.otuk-day{border-color:#F2622E;color:#C2410C;}
.date-btn.active.otuk-day{background:#C2410C;color:#fff;}

.tbl-wrap{overflow-x:auto;-webkit-overflow-scrolling:touch;}
.mv-grid{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-top:8px;}

@media(max-width:768px){
  .hd-in{padding:14px 16px;}
  header h1{font-size:17px;}
  .hd-nav{width:100%;flex-wrap:nowrap;}
  .seg{flex:1;}
  .seg a{flex:1;text-align:center;padding:8px 6px;}
  .hd-btn{width:44px;height:44px;padding:0;justify-content:center;flex:none;}
  .hd-btn-t{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);}
  .cat-tabs{padding:0 8px;}
  .cat-tab{padding:14px 10px 12px;}
  .wrap{padding:16px 12px 32px;}
  .grid2{grid-template-columns:1fr;}
  .grid3{grid-template-columns:repeat(2,1fr);}
  .card{padding:16px;border-radius:14px;margin-bottom:14px;}
  .card.flush > h2{padding:16px 16px 0;}
  .card h2{font-size:16px;}
  .kpi-grid{grid-template-columns:1fr 1fr;gap:10px;margin-bottom:14px;}
  .kpi{padding:14px;border-radius:14px;}
  .kpi-v{font-size:22px;}
  table{font-size:13px;}
  th,td{padding:9px 10px;}
  .top-tbl th:first-child,.top-tbl td:first-child{padding-left:16px;}
  .stat .n{font-size:22px;}
  .stat{padding:10px;}
  .brand-select-area{flex-direction:column;align-items:stretch;}
  .brand-select-area select{min-width:0;width:100%;}
  .chart-wrap{height:200px;}
  .chart-wrap2{height:160px;}
  .mv-grid{grid-template-columns:1fr;}
  .kw-month-bar .kw-hint{margin-left:0;width:100%;}
}
@media(max-width:480px){
  header h1{font-size:16px;}
  .hd-meta{font-size:11.5px;gap:10px;}
  .kpi-v{font-size:20px;}
  .stat .n{font-size:18px;}
  .stat .l{font-size:11px;}
}

/* 키워드 검색 */
#keyword-search-section{display:none;}
.kw-input-wrap{display:flex;gap:12px;align-items:center;margin-bottom:14px;flex-wrap:wrap;}
.kw-input-wrap input[type=text]{flex:1;min-width:200px;height:52px;padding:0 18px;border-radius:14px;
  border:1.5px solid var(--ink);font:inherit;font-size:16px;font-weight:600;color:var(--ink);outline:none;}
.kw-input-wrap input[type=text]:focus{box-shadow:0 0 0 3px rgba(31,111,74,.18);border-color:var(--pri);}
.kw-result-meta{font-size:13px;color:var(--ink3);white-space:nowrap;}
.kw-slicer{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:18px;}
.kw-slicer-label{font-size:13px;font-weight:700;color:var(--ink2);margin-right:2px;}
.kw-seg{display:flex;padding:3px;border-radius:10px;background:var(--chip);gap:2px;}
.kw-period{padding:7px 14px;border-radius:8px;border:0;background:none;font:inherit;font-size:13px;color:var(--ink2);cursor:pointer;}
.kw-period.active{background:#fff;box-shadow:0 1px 2px rgba(20,32,26,.12);font-weight:700;color:var(--ink);}
.kw-period:hover:not(.active){color:var(--ink);}
.kw-divider{width:1px;height:22px;background:var(--line);color:transparent;overflow:hidden;}
.kw-date-range{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}
.kw-date-range input[type=date]{padding:7px 10px;border-radius:8px;border:1px solid #D5DBD4;font:inherit;font-size:13px;cursor:pointer;color:var(--ink);}
.kw-date-range input[type=date]:focus{outline:2px solid var(--pri);outline-offset:1px;}
.kw-date-sep{font-size:13px;color:var(--ink3);}
.kw-tag{display:inline-block;padding:2px 8px;border-radius:999px;font-size:11.5px;font-weight:700;white-space:nowrap;}
.kw-tag-skin{background:#E5F3EA;color:#1F6F4A;}
.kw-tag-body{background:#E6EFFF;color:#1D55B0;}
.kw-tag-hair{background:#FFEDE3;color:#C2410C;}
.kw-tag-make{background:#FCE7F0;color:#A3174F;}
.kw-tag-mask{background:#F0EAFF;color:#5B33B0;}
.kw-tag-clean{background:#E0F5F4;color:#0E6E6D;}
.kw-empty{color:var(--ink3);font-size:14px;text-align:center;padding:40px 0;}
.kw-tbl{table-layout:fixed;min-width:900px;}
.kw-tbl td{vertical-align:top;}
.kw-main{font-size:15px;font-weight:800;}
.kw-main small{font-size:12px;font-weight:500;color:var(--ink3);}
.kw-sub{display:block;font-size:12.5px;color:var(--ink3);margin-top:4px;white-space:nowrap;}
.kw-sub b{color:var(--ink);font-weight:700;}
mark.kw-hl{background:#EEF8CF;color:var(--ink);font-weight:700;padding:0 2px;border-radius:3px;}

/* 멀티 플랫폼 전용 */
.pname{overflow:hidden;}
.brand-link{font-size:13px;font-weight:700;color:var(--pri);text-decoration:none;}
.brand-link:hover{text-decoration:underline;}
.p-name a{color:var(--ink);text-decoration:none;}.p-name a:hover{text-decoration:underline;}
.c-chg{white-space:nowrap;font-variant-numeric:tabular-nums;}
.c-rate{white-space:nowrap;font-size:13px;}
.c-rate span{color:var(--ink3);font-size:12px;}
.t-re{background:var(--chip);color:var(--ink2);border-color:transparent;}
.mini td{padding:9px 12px;}
.mini .pname{max-width:0;}
.mini .pname b{color:var(--ink);}
.mini .pname span{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.exit-note{font-size:12.5px;color:var(--ink3);margin-top:10px;}
.grid3 > .card{margin-bottom:0;}
.grid3{margin-bottom:20px;}
.share-row{display:grid;grid-template-columns:110px minmax(0,1fr) 40px;align-items:center;gap:10px;margin-bottom:8px;font-size:13px;}
.share-row .nm{overflow:hidden;white-space:nowrap;text-overflow:ellipsis;font-weight:600;color:var(--ink);}
.share-row .bar{background:var(--line2);border-radius:8px;height:8px;overflow:hidden;}
.share-row .bar i{display:block;height:100%;background:var(--pri);border-radius:8px;}
.share-row .ct{text-align:right;color:var(--ink2);font-variant-numeric:tabular-nums;}
@media(max-width:1000px){.grid3{grid-template-columns:1fr;}}
</style>
</head>
<body>
<header>
  <div class="hd-in">
    <div class="hd-brand">
      <div class="hd-logo"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#0F3D2A" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 19V10"/><path d="M10 19V5"/><path d="M16 19v-6"/><path d="M21 19H3"/></svg></div>
      <div>
        <h1>${esc(P.name)} 대시보드</h1>
        <div class="hd-meta"><span>${esc(P.sub)}</span><span>기준 <b>${latestDate}</b></span><span>수집 <b>${allDates.length}</b>일</span><span>카테고리 <b>${categories.length}</b>개</span></div>
      </div>
    </div>
    <div class="hd-nav">
      <nav class="seg" aria-label="플랫폼">${NAV.map(n => `<a href="${n.href}"${n.key === P.key ? ' class="on"' : ''}>${n.label}</a>`).join('')}</nav>
      <a class="hd-btn" href="data.html"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 21h14"/></svg><span class="hd-btn-t">Raw 데이터</span></a>
    </div>
  </div>
</header>

<div class="tabbar">
  <nav class="cat-tabs" aria-label="카테고리">
    <button class="cat-tab active" onclick="switchCat('all',this)">전체</button>
    ${categories.map(c => `<button class="cat-tab" onclick="switchCat('${c}',this)">${catLabels[c]}</button>`).join('')}
    <span class="tab-sep"></span>
    <button class="cat-tab" onclick="switchCat('keyword',this)">키워드 검색</button>
  </nav>
</div>

<div class="wrap">
  <div id="kw-month-bar" class="kw-month-bar">
    <b>키워드 인사이트</b><span>기간</span>
    <select id="kw-month-sel" onchange="renderKeywords(this.value)">
      ${months.slice().reverse().map(m => `<option value="${m}"${m === kwMonthLatest ? ' selected' : ''}>${m.slice(0, 4)}년 ${+m.slice(5)}월</option>`).join('')}
    </select>
    <span class="kw-hint">상품명 언급 빈도(해당 월 등장 상품 수)</span>
  </div>

  ${categories.map(cat => `<div class="card cat-section kw-card" data-cat="${cat}">
    <h2>${catLabels[cat]} 키워드 인사이트</h2>
    <div class="kw-types" id="kwtypes-${cat}"></div>
  </div>`).join('')}

  ${categories.map(cat => {
    const I = catInfo[cat];
    const top10 = I.items.slice(0, 10);
    const newOnes = I.items.filter(p => p.status === 'NEW' || p.status === 'RE');
    const reCnt = I.items.filter(p => p.status === 'RE').length;
    const r0 = I.risers[0];
    const discs = top10.filter(p => p.discount_rate).map(p => ({ b: p.brand_name, r: +p.discount_rate }));
    const avgDisc = discs.length ? discs.reduce((a, d) => a + d.r, 0) / discs.length : null;
    const maxD = discs.reduce((m, d) => (!m || d.r > m.r) ? d : m, null);
    const minD = discs.reduce((m, d) => (!m || d.r < m.r) ? d : m, null);
    const pct = r => Math.round(r * 100) + '%';
    const s0 = I.brandShare[0];
    const kpis = [
      { l: 'TOP100 신규 진입', v: I.prev ? newOnes.length : '—', u: I.prev ? '개 상품' : '',
        s: I.prev ? '첫 등장 ' + (newOnes.length - reCnt) + ' · 재진입 ' + reCnt + ' · 이탈 ' + I.exits.length : '직전 수집일 없음' },
      { l: '최대 급상승', v: r0 ? '▲' + r0.rank_change : '—', u: r0 ? '위' : '', up: !!r0,
        s: r0 ? esc(r0.brand_name) + ' · ' + r0.prev_rank + '위 → ' + r0.rank + '위' : (I.prev ? '상승한 상품 없음' : '직전 수집일 없음') },
      { l: 'TOP10 평균 할인율', v: avgDisc == null ? '—' : (Math.round(avgDisc * 1000) / 10).toFixed(1), u: avgDisc == null ? '' : '%',
        s: maxD ? '최대 ' + pct(maxD.r) + ' ' + esc(maxD.b) + ' · 최소 ' + pct(minD.r) + ' ' + esc(minD.b) : '할인 정보 없음' },
      { l: 'TOP100 최다 상품 브랜드', v: s0 ? s0.count : '—', u: s0 ? '개 상품' : '',
        s: s0 ? esc(s0.name) + ' · 최고 ' + s0.best + '위' : '브랜드 정보 없음' },
    ];
    const splitName = (full, brand) => {
      let name = full || '';
      const tags = [];
      const m = name.match(/^\[([^\]]+)\]\s*/);
      if (m) { name = name.slice(m[0].length); m[1].split(/[\/ㅣ|]/).map(x => x.trim()).filter(Boolean).slice(0, 3).forEach(t => tags.push(t)); }
      if (brand && name.toLowerCase().indexOf(brand.toLowerCase() + ' ') === 0) name = name.slice(brand.length + 1);
      return { name, tags };
    };
    const tagCls = t => /1\+1|특가|세일|sale/i.test(t) ? 'ptag-deal' : /에디션|콜라보|한정|edition|collab|limited/i.test(t) ? 'ptag-ed' : /단독|exclusive/i.test(t) ? 'ptag-pick' : '';
    return `<div class="cat-section cat-only" data-cat="${cat}">
      <div class="sec-h">오늘의 변화 <span>${catLabels[cat]} · ${I.prev ? `직전 수집일(${I.prev}) 대비` : '첫 수집일'}</span></div>
      <div class="kpi-grid">${kpis.map(k => `<div class="kpi"><span class="kpi-l">${k.l}</span>
        <span class="kpi-v${k.up ? ' up' : ''}">${k.v}${k.u ? `<small>${k.u}</small>` : ''}</span>
        <span class="kpi-s">${k.s}</span></div>`).join('')}</div>
    </div>
    <div class="cat-section" data-cat="${cat}">
    <div class="card flush">
      <h2>${catLabels[cat]} 오늘 TOP <span class="top-n">10</span><span class="sub">${I.today} 수집${I.prev ? ` · 변동은 직전 수집일(${I.prev}) 대비` : ''}</span></h2>
      <div class="tbl-wrap"><table class="top-tbl" style="min-width:900px;">
      <colgroup><col style="width:68px"><col style="width:76px"><col><col style="width:104px"><col style="width:64px"><col style="width:120px"><col style="width:180px"></colgroup>
      <thead><tr><th>순위</th><th>변동</th><th>상품</th><th class="th-r">판매가</th><th class="th-r">할인</th><th>평점(리뷰)</th><th>배지</th></tr></thead><tbody>
      ${I.items.map(p => {
        const { name, tags } = splitName(p.product_name, p.brand_name);
        return `<tr class="${p.rank > 10 ? 'rank-rest' : ''}">
        <td>${rankBadge(p.rank)}</td>
        <td class="c-chg">${changeCell(p)}</td>
        <td class="p-cell"><div class="p-top">${brandLink(cat, p.brand_name)}${tags.map(t => `<span class="ptag ${tagCls(t)}">${esc(t)}</span>`).join('')}</div>
          <span class="p-name" title="${esc(p.product_name)}">${esc(name)}</span></td>
        <td class="c-price">${fmtPrice(p.sale_price)}</td>
        <td class="c-disc">${p.discount_rate ? Math.round(p.discount_rate * 100) + '%' : '-'}</td>
        <td class="c-rate">${rating(p)}</td>
        <td>${badgeTags(p.badges)}</td>
      </tr>`; }).join('')}
      </tbody></table></div>
    </div>
    <div class="grid3 cat-only" data-cat="${cat}">
      <div class="card flush">
        <h2>순위 급상승</h2>
        ${I.risers.length === 0 ? '<p class="no-data">직전 수집일 대비 상승한 상품이 없어요.</p>' : `<div class="tbl-wrap"><table class="mini" style="table-layout:fixed;"><colgroup><col style="width:64px"><col style="width:60px"><col></colgroup><thead><tr><th>순위</th><th>변동</th><th>브랜드 · 상품</th></tr></thead><tbody>
        ${I.risers.map(p => `<tr><td>${p.rank}위</td><td><span class="up">▲${p.rank_change}</span></td><td class="pname" title="${esc(p.product_name)}"><b>${esc(p.brand_name)}</b><span>${esc(p.product_name)}</span></td></tr>`).join('')}
        </tbody></table></div>`}
      </div>
      <div class="card flush">
        <h2>신규 진입 · 재진입</h2>
        ${I.newcomers.length === 0 ? '<p class="no-data">오늘 새로 들어온 상품이 없어요.</p>' : `<div class="tbl-wrap"><table class="mini" style="table-layout:fixed;"><colgroup><col style="width:64px"><col style="width:76px"><col></colgroup><thead><tr><th>순위</th><th>구분</th><th>브랜드 · 상품</th></tr></thead><tbody>
        ${I.newcomers.map(p => `<tr><td>${p.rank}위</td><td>${changeCell(p)}</td><td class="pname" title="${esc(p.product_name)}"><b>${esc(p.brand_name)}</b><span>${esc(p.product_name)}</span></td></tr>`).join('')}
        </tbody></table></div>`}
        ${I.exits.length ? (() => { const bs = [...new Set(I.exits.map(p => p.brand_name).filter(Boolean))]; return `<p class="exit-note" style="padding:0 16px 14px;">이탈 ${I.exits.length}개 · ${bs.slice(0, 6).map(esc).join(', ')}${bs.length > 6 ? ' …' : ''}</p>`; })() : ''}
      </div>
      <div class="card">
        <h2>브랜드 점유<span class="sub">TOP100 내 상품 수</span></h2>
        ${I.brandShare.map(b => `<div class="share-row"><span class="nm" title="${esc(b.name)}">${esc(b.name)}</span><span class="bar"><i style="width:${Math.min(100, b.count / I.brandShare[0].count * 100)}%"></i></span><span class="ct">${b.count}개</span></div>`).join('')}
      </div>
    </div>
    </div>`;
  }).join('')}

  ${categories.map(cat => `<div class="card cat-section cat-only" data-cat="${cat}">
    <h2>${catLabels[cat]} TOP10 브랜드 순위 추이<span class="sub">최근 ${rankCharts[cat].labels.length}회 수집 · 브랜드별 최고 순위</span></h2>
    ${rankCharts[cat].labels.length < 2 ? '<p class="no-data">데이터가 2일 이상 쌓이면 차트가 표시됩니다.</p>' : `<div class="chart-wrap"><canvas id="rankChart-${cat}"></canvas></div>`}
  </div>`).join('')}

  <div id="keyword-search-section">
    <div class="card">
      <h2>키워드 검색</h2>
      <p class="cap" style="margin-bottom:14px;">제품명 또는 브랜드명으로 검색 · 기간을 선택하면 해당 구간 통계로 재계산됩니다.</p>
      <div class="kw-input-wrap">
        <input id="kw-input" type="text" placeholder="${P.lang === 'en' ? '예: serum, sunscreen, anua' : '예: 앰플, 선크림, 토리든'}" oninput="kwSearch()">
        <span class="kw-result-meta" id="kw-meta"></span>
      </div>
      <div class="kw-slicer">
        <span class="kw-slicer-label">기간</span>
        <div class="kw-seg">
        <button class="kw-period active" onclick="kwSetPeriod(0,this)">전체</button>
        <button class="kw-period" onclick="kwSetPeriod(7,this)">7일</button>
        <button class="kw-period" onclick="kwSetPeriod(14,this)">14일</button>
        <button class="kw-period" onclick="kwSetPeriod(30,this)">30일</button>
        </div>
        <span class="kw-divider">|</span>
        <div class="kw-date-range">
          <span class="kw-slicer-label">직접 선택</span>
          <input type="date" id="kw-from" onchange="kwSetCustom()"><span class="kw-date-sep">~</span><input type="date" id="kw-to" onchange="kwSetCustom()">
        </div>
      </div>
      <div id="kw-results"><p class="kw-empty">검색어를 입력하면 결과가 표시됩니다.</p></div>
    </div>
  </div>

  <div class="card" id="brand-analysis-card">
    <h2>브랜드별 상세 분석</h2>
    <div class="brand-select-area">
      <span style="font-size:13px;font-weight:600;color:#4A5650;">카테고리</span>
      <select id="brand-cat-sel" onchange="refreshBrandList()">
        ${categories.map(c => `<option value="${c}">${catLabels[c]}</option>`).join('')}
      </select>
      <span style="font-size:13px;font-weight:600;color:#4A5650;">브랜드</span>
      <select id="brand-sel" onchange="showBrandDetail()"><option value="">-- 브랜드를 선택하세요 --</option></select>
    </div>
    <div id="brand-detail" class="brand-detail">
      <div class="grid2" style="margin-bottom:14px;">
        <div><p class="cap">최고 순위 추이 (숫자가 작을수록 상위)</p><div class="chart-wrap2"><canvas id="brandRankChart"></canvas></div></div>
        <div><p class="cap">TOP100 내 상품 수</p><div class="chart-wrap2"><canvas id="brandCountChart"></canvas></div></div>
      </div>
      <div id="brand-products-wrap"></div>
    </div>
  </div>
</div>

<script>
const CURRENCY = ${json(currency)};
const ALL_DATES = ${json(allDates)};
const CAT_LABELS = ${json(catLabels)};
const CATS = ${json(categories)};
const RANK_CHARTS = ${json(rankCharts)};
const BRAND_HISTORY = ${json(brandHistory)};
const BRAND_NAMES = ${json(brandNamesByCat)};
const TODAY = ${json(todayByCat)};
const PRODUCTS = ${json(products)};
const KEYWORD_BY_MONTH = ${json(keywordByMonth)};
const KW_TYPES = ${json(KW_TYPES)};

const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const fmtPrice = v => v == null ? '-' : CURRENCY === 'USD' ? '$' + (+v).toFixed(2) : Math.round(+v).toLocaleString('ko-KR') + '원';

// 순위 추이 차트: 화면에 보이는 상태에서 만든 뒤 cat-only 를 숨긴다(크기 계산 문제 방지)
CATS.forEach(cat => {
  const el = document.getElementById('rankChart-' + cat);
  if (!el) return;
  new Chart(el, {
    type: 'line', data: RANK_CHARTS[cat],
    options: { responsive: true, maintainAspectRatio: false,
      scales: { y: { reverse: true, min: 1, ticks: { color: '#6B756F' }, grid: { color: '#EEF1ED' }, border: { display: false }, title: { display: true, text: '순위', color: '#6B756F' } },
        x: { ticks: { color: '#6B756F' }, grid: { display: false } } },
      plugins: { legend: { position: window.innerWidth < 600 ? 'bottom' : 'right', labels: { font: { size: 12, family: 'Inter, Noto Sans KR' }, color: '#14201A', boxWidth: 10, boxHeight: 10, usePointStyle: true, pointStyle: 'rectRounded' } },
        tooltip: { callbacks: { label: c => c.dataset.label + ': ' + c.raw + '위' } } } },
  });
});
document.querySelectorAll('.cat-only').forEach(el => { el.style.display = 'none'; });

function switchCat(cat, btn) {
  document.querySelectorAll('.cat-tab').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  const kw = document.getElementById('keyword-search-section');
  const bar = document.getElementById('kw-month-bar');
  const brand = document.getElementById('brand-analysis-card');
  if (cat === 'keyword') {
    document.querySelectorAll('[data-cat]').forEach(el => { if (!el.classList.contains('brand-link')) el.style.display = 'none'; });
    bar.style.display = 'none'; brand.style.display = 'none'; kw.style.display = 'block';
    document.body.classList.remove('show-rest');
    document.getElementById('kw-input').focus();
    return;
  }
  kw.style.display = 'none'; bar.style.display = ''; brand.style.display = '';
  const showRest = cat !== 'all';
  document.body.classList.toggle('show-rest', showRest);
  document.querySelectorAll('.top-n').forEach(el => { el.textContent = showRest ? '100' : '10'; });
  document.querySelectorAll('.cat-section, .cat-only').forEach(el => {
    const match = cat === 'all' || cat === el.dataset.cat;
    const hide = cat === 'all' && el.classList.contains('cat-only');
    el.style.display = match && !hide ? '' : 'none';
  });
  if (cat !== 'all') { document.getElementById('brand-cat-sel').value = cat; refreshBrandList(); }
}

const KW_CLASS = { '제품': 'prod', '성분': 'ingr', '효능': 'effi', '마케팅': 'mkt' };
function renderKeywords(month) {
  const perCat = KEYWORD_BY_MONTH[month] || {};
  CATS.forEach(cat => {
    const box = document.getElementById('kwtypes-' + cat);
    const byType = perCat[cat] || {};
    if (!KW_TYPES.some(t => (byType[t] || []).length)) { box.innerHTML = '<p class="no-data" style="grid-column:1/-1;">이 달 추출된 키워드가 없어요.</p>'; return; }
    box.innerHTML = KW_TYPES.map(t => '<div class="kw-type kw-' + KW_CLASS[t] + '"><div class="kw-type-h kw-t-' + KW_CLASS[t] + '"><span>' + t + '</span></div>' +
      ((byType[t] || []).map(r => '<span class="kw-chip">' + esc(r.w) + '<b>' + r.n + '</b></span>').join('') || '<span class="no-data" style="font-size:12px;">-</span>') + '</div>').join('');
  });
}
(function () { const s = document.getElementById('kw-month-sel'); if (s && s.value) renderKeywords(s.value); })();

// ── 키워드 검색 ──
let kwFrom = ALL_DATES[0] || '', kwTo = ALL_DATES[ALL_DATES.length - 1] || '';
(function () {
  const f = document.getElementById('kw-from'), t = document.getElementById('kw-to');
  f.min = t.min = kwFrom; f.max = t.max = kwTo; f.value = kwFrom; t.value = kwTo;
})();
function kwSetPeriod(days, btn) {
  document.querySelectorAll('.kw-period').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  const max = ALL_DATES[ALL_DATES.length - 1];
  let min = ALL_DATES[0];
  if (days) { const c = new Date(max); c.setDate(c.getDate() - (days - 1)); const cs = c.toISOString().slice(0, 10); min = ALL_DATES.find(d => d >= cs) || min; }
  kwFrom = min; kwTo = max;
  document.getElementById('kw-from').value = min; document.getElementById('kw-to').value = max;
  kwSearch();
}
function kwSetCustom() {
  const f = document.getElementById('kw-from').value, t = document.getElementById('kw-to').value;
  if (!f || !t) return;
  kwFrom = f; kwTo = t < f ? f : t;
  document.querySelectorAll('.kw-period').forEach(b => b.classList.remove('active'));
  kwSearch();
}
function kwSearch() {
  const q = document.getElementById('kw-input').value.trim().toLowerCase();
  const meta = document.getElementById('kw-meta'), box = document.getElementById('kw-results');
  if (!q) { meta.textContent = ''; box.innerHTML = '<p class="kw-empty">검색어를 입력하면 결과가 표시됩니다.</p>'; return; }
  const res = PRODUCTS.filter(p => (p.n || '').toLowerCase().includes(q) || (p.b || '').toLowerCase().includes(q)).map(p => {
    const e = Object.entries(p.d).filter(([d]) => d >= kwFrom && d <= kwTo);
    if (!e.length) return null;
    const r = e.map(x => x[1][0]), pr = e.map(x => x[1][1]).filter(v => v != null), ds = e.map(x => x[0]).sort();
    return { p, avg: Math.round(r.reduce((a, b) => a + b, 0) / r.length * 10) / 10, best: Math.min(...r), worst: Math.max(...r),
      minP: pr.length ? Math.min(...pr) : null, maxP: pr.length ? Math.max(...pr) : null, cnt: ds.length, first: ds[0], last: ds[ds.length - 1] };
  }).filter(Boolean).sort((a, b) => a.avg - b.avg);
  meta.textContent = res.length ? res.length + '개 제품' : '';
  if (!res.length) { box.innerHTML = '<p class="kw-empty">"' + esc(q) + '" 검색 결과가 없습니다.</p>'; return; }
  const hl = t => {
    const raw = String(t || ''); const i = raw.toLowerCase().indexOf(q);
    return i < 0 ? esc(raw) : esc(raw.slice(0, i)) + '<mark class="kw-hl">' + esc(raw.slice(i, i + q.length)) + '</mark>' + esc(raw.slice(i + q.length));
  };
  const priceOf = v => v == null ? '-' : CURRENCY === 'USD' ? '$' + (+v).toFixed(2) : Math.round(+v).toLocaleString('ko-KR');
  const unit = CURRENCY === 'USD' ? '' : '<small>원</small>';
  box.innerHTML = '<div class="tbl-wrap"><table class="kw-tbl"><colgroup><col><col style="width:180px"><col style="width:190px"><col style="width:220px"></colgroup>' +
    '<thead><tr><th>상품</th><th>순위 <span style="font-weight:400">평균 · 최고–최저</span></th><th>가격 <span style="font-weight:400">최저–최고</span></th><th>노출 <span style="font-weight:400">일수 · 첫–마지막</span></th></tr></thead><tbody>' +
    res.map(s => '<tr><td style="overflow:hidden;"><div class="p-top"><span class="kw-tag kw-tag-skin">' + esc(CAT_LABELS[s.p.c] || s.p.c) + '</span>' +
      '<span class="p-brand">' + hl(s.p.b || '-') + '</span></div><span class="p-name" title="' + esc(s.p.n) + '">' + hl(s.p.n) + '</span></td>' +
      '<td><span class="kw-main">' + s.avg + '<small>위</small></span><span class="kw-sub">최고 <b>' + s.best + '</b> – 최저 ' + s.worst + '</span></td>' +
      '<td><span class="kw-main">' + priceOf(s.minP) + unit + '</span><span class="kw-sub">최고 ' + priceOf(s.maxP) + '</span></td>' +
      '<td><span class="kw-main">' + s.cnt + '<small>일</small></span><span class="kw-sub">' + s.first + ' – ' + s.last + '</span></td></tr>').join('') +
    '</tbody></table></div>';
}

// ── 브랜드 상세 ──
function refreshBrandList() {
  const cat = document.getElementById('brand-cat-sel').value;
  document.getElementById('brand-sel').innerHTML = '<option value="">-- 브랜드를 선택하세요 --</option>' +
    (BRAND_NAMES[cat] || []).map(b => '<option value="' + esc(b) + '">' + esc(b) + '</option>').join('');
  document.getElementById('brand-detail').classList.remove('show');
}
function selectBrand(cat, brand) {
  document.getElementById('brand-cat-sel').value = cat;
  refreshBrandList();
  document.getElementById('brand-sel').value = brand;
  showBrandDetail();
  document.getElementById('brand-analysis-card').scrollIntoView({ behavior: 'smooth' });
}
let rankChart = null, countChart = null;
function showBrandDetail() {
  const cat = document.getElementById('brand-cat-sel').value, brand = document.getElementById('brand-sel').value;
  const detail = document.getElementById('brand-detail');
  if (!brand) { detail.classList.remove('show'); return; }
  const h = (BRAND_HISTORY[cat] || {})[brand] || {};
  const dates = ALL_DATES.filter(d => h[d]);
  if (rankChart) rankChart.destroy();
  rankChart = new Chart(document.getElementById('brandRankChart'), {
    type: 'line', data: { labels: dates, datasets: [{ data: dates.map(d => h[d].rank), borderColor: '#1F6F4A', backgroundColor: 'rgba(31,111,74,.10)', borderWidth: 2, tension: .3, pointRadius: 3, fill: true }] },
    options: { responsive: true, maintainAspectRatio: false, scales: { y: { reverse: true, min: 1 } }, plugins: { legend: { display: false }, tooltip: { callbacks: { label: c => c.raw + '위' } } } },
  });
  if (countChart) countChart.destroy();
  countChart = new Chart(document.getElementById('brandCountChart'), {
    type: 'bar', data: { labels: dates, datasets: [{ data: dates.map(d => h[d].n), backgroundColor: '#1F6F4A', borderRadius: 4 }] },
    options: { responsive: true, maintainAspectRatio: false, scales: { y: { beginAtZero: true, ticks: { precision: 0 } } }, plugins: { legend: { display: false }, tooltip: { callbacks: { label: c => c.raw + '개' } } } },
  });
  const prods = (TODAY[cat] || []).filter(p => p.b === brand);
  document.getElementById('brand-products-wrap').innerHTML = !prods.length ? '<p class="no-data">오늘 랭킹에 없음</p>' :
    '<p class="cap">오늘 랭킹 상품</p><div class="tbl-wrap"><table><thead><tr><th>순위</th><th>상품명</th><th>정가</th><th>판매가</th><th>할인율</th><th>평점(리뷰)</th></tr></thead><tbody>' +
    prods.map(p => '<tr><td>' + p.r + '위</td><td>' + esc(p.n) + '</td><td>' + fmtPrice(p.lp) + '</td><td>' + fmtPrice(p.sp) + '</td><td>' +
      (p.dr ? Math.round(p.dr * 100) + '%' : '-') + '</td><td>' + (p.rt != null ? '★' + (+p.rt).toFixed(1) + (p.rv != null ? ' (' + (+p.rv).toLocaleString() + ')' : '') : '-') + '</td></tr>').join('') +
    '</tbody></table></div>';
  detail.classList.add('show');
}
refreshBrandList();
</script>
</body>
</html>`;
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const fromJson = args['from-json'] ? JSON.parse(fs.readFileSync(args['from-json'], 'utf8')) : null;
  let written = 0;
  for (const P of PLATFORMS) {
    const rows = fromJson ? fromJson.filter(r => r.platform === P.key) : await fetchPlatformRows(P.key);
    if (rows.length === 0) { console.log(`  ⚠️  ${P.key}: 데이터 없음 — 페이지 생성 건너뜀`); continue; }
    const A = aggregate(P, rows);
    const out = path.join(OUT_DIR, P.file);
    fs.writeFileSync(out, buildHtml(P, A), 'utf8');
    written++;
    console.log(`  ✅ ${P.key}: ${rows.length}행, ${A.allDates.length}일 (${A.allDates[0]}~${A.latestDate}) → ${out}`);
  }
  if (written === 0) throw new Error('생성된 페이지가 없음');
}

main().catch(e => { console.error('❌', e.message); process.exit(1); });

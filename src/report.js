const { fetchAllSnapshots, fetchAllChanges } = require('./database');
const { makeProductKey, normalizeBrand } = require('./normalizer');
const { CATEGORIES } = require('./categories');
const fs   = require('fs');
const path = require('path');
require('dotenv').config();

// 카테고리 라벨/표시순서는 categories.js를 단일 출처로 사용한다.
// (예전엔 이 파일 안에 라벨 맵이 4군데 중복돼 있어 카테고리 추가 시 누락이 발생했음)
const CAT_ORDER  = CATEGORIES.map(c => c.name);
const CAT_LABEL  = Object.fromEntries(CATEGORIES.map(c => [c.name, c.label]));
// 키워드 검색 결과의 카테고리 배지 색상 클래스
const CAT_TAG_CLASS = {
  skincare:  'kw-tag-skin',
  bodycare:  'kw-tag-body',
  haircare:  'kw-tag-hair',
  makeup:    'kw-tag-make',
  maskpack:  'kw-tag-mask',
  cleansing: 'kw-tag-clean',
};

async function generateReport() {
  console.log('\n[리포트] 대시보드 생성 중...');

  const snaps   = await fetchAllSnapshots();
  const changes = await fetchAllChanges();

  if (snaps.length === 0) {
    console.log('  데이터가 아직 없어요.');
    return;
  }

  // ── 날짜 / 카테고리 목록 ──────────────────────────────────────────
  const allDates    = [...new Set(snaps.map(r => r.snapshot_date))].sort();
  const latestDate  = allDates[allDates.length - 1];
  const CATEG_ORDER = CAT_ORDER;
  const categories  = [...new Set(snaps.map(r => r.category))].sort(
    (a, b) => {
      const ai = CATEG_ORDER.indexOf(a); const bi = CATEG_ORDER.indexOf(b);
      return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
    }
  );

  // ── 카테고리 × 날짜별 스냅샷 ─────────────────────────────────────
  const byCategDate = {}; // { skincare: { '2026-04-12': [...] } }
  categories.forEach(cat => { byCategDate[cat] = {}; });
  snaps.forEach(s => {
    if (!byCategDate[s.category]) byCategDate[s.category] = {};
    if (!byCategDate[s.category][s.snapshot_date]) byCategDate[s.category][s.snapshot_date] = [];
    byCategDate[s.category][s.snapshot_date].push(s);
  });
  // 각 날짜 내 rank 오름차순 정렬
  Object.values(byCategDate).forEach(dateMap =>
    Object.values(dateMap).forEach(arr => arr.sort((a, b) => +a.rank - +b.rank))
  );

  // ── 브랜드별 순위/가격 히스토리 ───────────────────────────────────
  // { skincare: { '바이오더마': { '2026-04-12': { rank, price } } } }
  const brandHistory = {};
  categories.forEach(cat => { brandHistory[cat] = {}; });
  snaps.forEach(s => {
    const cat   = s.category;
    const brand = s.brand_name_raw;
    if (!brand) return;
    if (!brandHistory[cat][brand]) brandHistory[cat][brand] = {};
    const prev = brandHistory[cat][brand][s.snapshot_date];
    // 같은 날 같은 브랜드가 여럿이면 가장 높은 순위(낮은 rank 숫자) 유지
    if (!prev || +s.rank < +prev.rank) {
      brandHistory[cat][brand][s.snapshot_date] = {
        rank:  +s.rank,
        price: +s.sale_price || null,
      };
    }
  });

  // ── 오특 날짜 ────────────────────────────────────────────────────
  const otukDates = {}; // { skincare: Set, bodycare: Set }
  categories.forEach(cat => { otukDates[cat] = new Set(); });
  snaps.filter(s => s.has_otuk === 'true' || s.has_otuk === true)
       .forEach(s => otukDates[s.category]?.add(s.snapshot_date));

  // ── 오늘 변동 데이터 (카테고리 구분용) ───────────────────────────
  // raw_snapshots에 product_key 컬럼이 없으므로, brand_name_raw+product_name_raw로 재계산해 매핑
  const keyToCategory    = {};
  const keyToProductName = {};
  const keyToBrandName   = {};
  snaps.forEach(s => {
    const k = makeProductKey(s.brand_name_raw, s.product_name_raw);
    keyToCategory[k]    = s.category;
    keyToProductName[k] = s.product_name_raw;
    keyToBrandName[k]   = s.brand_name_raw;
  });

  const todayChanges = changes.filter(c => c.snapshot_date === latestDate);
  todayChanges.forEach(c => {
    c._category     = keyToCategory[c.product_key]    || 'unknown';
    c._product_name = keyToProductName[c.product_key] || '';
    c._brand_name   = keyToBrandName[c.product_key]   || c.brand_key;
  });

  // ── 브랜드 진입 / 이탈 이력 ──────────────────────────────────────
  // raw_snapshots 전체를 기반으로 계산 → 기존 데이터 자동 포함
  // brandMovements[cat][date] = { entries: [{name, rank, isFirstEver}], exits: [{name, lastRank}] }
  const brandMovements = {};
  categories.forEach(cat => {
    brandMovements[cat] = {};
    const catDates = allDates.filter(d => byCategDate[cat]?.[d]);

    for (let i = 1; i < catDates.length; i++) {
      const prevD = catDates[i - 1];
      const currD = catDates[i];

      // 날짜별 브랜드 Map: brandKey → { name, rank }
      const prevBrands = new Map();
      const currBrands = new Map();
      (byCategDate[cat][prevD] || []).forEach(p => {
        const k = normalizeBrand(p.brand_name_raw);
        if (!prevBrands.has(k)) prevBrands.set(k, { name: p.brand_name_raw, rank: +p.rank });
      });
      (byCategDate[cat][currD] || []).forEach(p => {
        const k = normalizeBrand(p.brand_name_raw);
        if (!currBrands.has(k)) currBrands.set(k, { name: p.brand_name_raw, rank: +p.rank });
      });

      // 역대 첫 등장 판별용: currD 이전 모든 날짜에 등장한 브랜드 key 집합
      const allPrevKeys = new Set();
      catDates.slice(0, i).forEach(pd =>
        (byCategDate[cat][pd] || []).forEach(p => allPrevKeys.add(normalizeBrand(p.brand_name_raw)))
      );

      // 신규 진입: currD에 있지만 prevD에 없는 브랜드
      const entries = [];
      currBrands.forEach((info, key) => {
        if (!prevBrands.has(key))
          entries.push({ name: info.name, rank: info.rank, isFirstEver: !allPrevKeys.has(key) });
      });

      // 이탈: prevD에 있지만 currD에 없는 브랜드
      const exits = [];
      prevBrands.forEach((info, key) => {
        if (!currBrands.has(key))
          exits.push({ name: info.name, lastRank: info.rank });
      });

      if (entries.length > 0 || exits.length > 0)
        brandMovements[cat][currD] = {
          entries: entries.sort((a, b) => a.rank - b.rank),
          exits:   exits.sort((a, b) => a.lastRank - b.lastRank),
        };
    }
  });

  // ── 제품별 날짜별 데이터 (키워드 검색 + 기간 슬라이서용) ──────────
  const productMap = {};
  snaps.forEach(s => {
    const key = s.brand_name_raw + '||' + s.product_name_raw + '||' + s.category;
    if (!productMap[key]) {
      productMap[key] = {
        product_name: s.product_name_raw,
        brand_name:   s.brand_name_raw,
        category:     s.category,
        byDate: {},
      };
    }
    const e = productMap[key];
    const d = s.snapshot_date;
    if (!e.byDate[d]) e.byDate[d] = { rank: null, price: null };
    // 같은 날 여러 행이면 가장 높은 순위(낮은 숫자) 유지
    if (s.rank && (e.byDate[d].rank === null || +s.rank < e.byDate[d].rank))
      e.byDate[d].rank = +s.rank;
    if (s.sale_price) e.byDate[d].price = +s.sale_price;
  });
  const productSummary = Object.values(productMap)
    .sort((a, b) => {
      const aRanks = Object.values(a.byDate).map(v => v.rank).filter(Boolean);
      const bRanks = Object.values(b.byDate).map(v => v.rank).filter(Boolean);
      const aAvg = aRanks.length ? aRanks.reduce((s,v)=>s+v,0)/aRanks.length : 999;
      const bAvg = bRanks.length ? bRanks.reduce((s,v)=>s+v,0)/bRanks.length : 999;
      return aAvg - bAvg;
    });

  // ── 직렬화할 데이터 오브젝트 ──────────────────────────────────────
  const DATA = {
    latestDate,
    allDates,
    categories,
    catLabels: CAT_LABEL,
    byCategDate,
    brandHistory,
    otukDates: Object.fromEntries(
      Object.entries(otukDates).map(([k, v]) => [k, [...v]])
    ),
    todayChanges,
    brandMovements,
    productSummary,
  };

  // ── HTML 생성 ─────────────────────────────────────────────────────
  const html = buildHtml(DATA);
  const outPath = process.env.DASHBOARD_PATH || 'dashboard.html';
  fs.writeFileSync(outPath, html, 'utf8');
  console.log(`  ✅ 대시보드 생성: ${outPath}`);

  // ── Raw 데이터 페이지 생성 ────────────────────────────────────────
  const dataHtml = buildDataHtml(snaps, changes);
  const dataPath = process.env.DATA_PAGE_PATH || path.join('..', 'data.html');
  fs.writeFileSync(dataPath, dataHtml, 'utf8');
  const dataMB = Buffer.byteLength(dataHtml, 'utf8') / 1024 / 1024;
  console.log(`  ✅ 데이터 페이지 생성: ${dataPath} (${dataMB.toFixed(1)}MB)`);
  // GitHub는 100MB 넘는 파일을 거부함 → 미리 경고
  if (dataMB > 80) console.warn(`::warning::data.html 이 ${dataMB.toFixed(1)}MB 입니다. 100MB를 넘으면 대시보드 배포가 실패합니다.`);
}

function buildHtml(D) {
  const { latestDate, allDates, categories, catLabels,
          byCategDate, brandHistory, otukDates, todayChanges, brandMovements, productSummary } = D;

  // ── 키워드 인사이트: 카테고리별 × 유형별(제품/성분/효능/마케팅) 언급 빈도 집계 ──
  // 사전(lexicon) 기반 부분일치 — "수분크림"에서 '수분'(효능)·'크림'(제품) 둘 다 카운트.
  // 언급수 = 해당 키워드를 상품명에 포함한 상품 개수(카테고리 TOP100 기준).
  const KW_LEX = {
    '제품': ['토너','세럼','앰플','크림','로션','에센스','미스트','오일','스틱','쿠션','파운데이션','틴트',
      '립','마스카라','아이라이너','섀도','블러셔','치크','컨실러','파우더','프라이머','클렌징','폼','스크럽',
      '필링','마스크','팩','패드','샴푸','트리트먼트','컨디셔너','바디워시','바디로션','바디크림','데오드란트',
      '핸드크림','선크림','선스틱','선세럼','선쿠션','젤','비누','밤','왁스','에어','스프레이',
      '클렌저','리무버','버블'],
    '성분': ['PDRN','시카','콜라겐','히알루론산','레티놀','나이아신아마이드','세라마이드','판테놀','어성초',
      '병풀','마데카','펩타이드','비타민','아연','살리실산','스쿠알란','티트리','녹차','프로폴리스','달팽이',
      '감초','알로에','카페인','아데노신','프로바이오','토코페롤','무씨','쌀','복숭아','도라지','캐모마일','centella'],
    '효능': ['진정','수분','보습','모공','미백','주름','탄력','리페어','쿨링','각질','트러블','재생','톤업',
      '영양','볼륨','손상','민감','저자극','약산성','흔적','홍조','촉촉','딥클렌징','세정','지속','커버','매트',
      '광채','글로우','컬','두피','탈모','향','퍼퓸','리프팅','브라이트닝','안티에이징','수분감','속건조','블랙헤드'],
    '마케팅': ['올영픽','기획','한정','대용량','증정','단독','1위','1등','NEW','세일','특가','리필','더블',
      '세트','에디션','신상','리뉴얼','업그레이드','사은품','쿠폰','오특','무료','최초','최대','선물','행사',
      'PICK','증량','한정수량','베스트','인기','추천'],
  };
  const KW_TYPES = ['제품','성분','효능','마케팅'];

  // 월 목록 (YYYY-MM, 오름차순) + 월별×카테고리×유형 집계
  const kwMonths = [...new Set(allDates.map(d => d.slice(0, 7)))].sort();
  // 월별 집계: 해당 월에 등장한 고유 상품(상품명 기준) 중 키워드 포함 상품 수
  const keywordByMonth = {};
  kwMonths.forEach(month => {
    const monthDates = allDates.filter(d => d.slice(0, 7) === month);
    const perCat = {};
    categories.forEach(cat => {
      const nameSet = new Set();
      monthDates.forEach(d => (byCategDate[cat]?.[d] || []).forEach(p => {
        if (p.product_name_raw) nameSet.add(p.product_name_raw.toLowerCase());
      }));
      const names = [...nameSet];
      const byType = {};
      KW_TYPES.forEach(type => {
        byType[type] = KW_LEX[type]
          .map(kw => ({ word: kw, count: names.filter(n => n.includes(kw.toLowerCase())).length }))
          .filter(r => r.count > 0)
          .sort((a, b) => b.count - a.count)
          .slice(0, 8);
      });
      perCat[cat] = byType;
    });
    keywordByMonth[month] = perCat;
  });
  const kwLatestMonth = kwMonths[kwMonths.length - 1] || '';

  // ── 이벤트 이력: 상품명/배지에서 행사·프로모션 감지 → 유형별 × 날짜별 정리 ──
  const EVENT_DEFS = [
    { key:'otuk',    icon:'🔥', label:'오특 (오늘의 특가)', test:(n,b,o)=> o===true||o==='true'||b.includes('오특') },
    { key:'olyoung', icon:'⭐', label:'올영픽',             test:(n)=> /올영픽/.test(n) },
    { key:'collab',  icon:'🤝', label:'콜라보 / 에디션',    test:(n)=> /콜라보|컬래버|collab|에디션/i.test(n) },
    { key:'model',   icon:'💁', label:'모델 / 인플루언서',  test:(n)=> /PICK/i.test(n) },
  ];
  const eventData = {};            // key -> { date -> [ {cat,brand,product,rank} ] }
  const eventProductSet = {};      // key -> Set(상품명) 누적 고유 상품 수
  EVENT_DEFS.forEach(def => { eventData[def.key] = {}; eventProductSet[def.key] = new Set(); });
  allDates.forEach(d => {
    categories.forEach(cat => {
      (byCategDate[cat]?.[d] || []).forEach(p => {
        const n = p.product_name_raw || '', b = p.badges || '', o = p.has_otuk;
        EVENT_DEFS.forEach(def => {
          if (def.test(n, b, o)) {
            (eventData[def.key][d] = eventData[def.key][d] || []).push(
              { cat, brand: p.brand_name_raw, product: p.product_name_raw, rank: p.rank });
            eventProductSet[def.key].add(cat + '|' + p.product_name_raw);
          }
        });
      });
    });
  });
  const EVENT_CAP = 60;  // 날짜·유형당 표시 상한

  // ── 순위 급상승 · 신규 진입/재진입 · 브랜드 점유 카드 (카테고리 탭에서만 표시) ──
  // 직전 수집일 대비. 상품 식별은 브랜드+상품명 정규화 키(makeProductKey).
  const escH = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c]));
  function insightCards(cat) {
    const dates = allDates.filter(d => byCategDate[cat]?.[d]?.length);
    const today = dates[dates.length - 1];
    const prev  = dates[dates.length - 2];
    const keyOf = p => makeProductKey(p.brand_name_raw, p.product_name_raw);
    const prevRank = new Map();
    (prev ? byCategDate[cat][prev] : []).forEach(p => { const k = keyOf(p); if (!prevRank.has(k)) prevRank.set(k, +p.rank); });
    const seenBefore = new Set();
    dates.slice(0, -1).forEach(d => byCategDate[cat][d].forEach(p => seenBefore.add(keyOf(p))));
    const todayKeys = new Set();
    const items = (byCategDate[cat][today] || []).map(p => {
      const k = keyOf(p); todayKeys.add(k);
      const pr = prevRank.get(k);
      return { rank: +p.rank, brand: p.brand_name_raw, name: p.product_name_raw,
        change: pr != null ? pr - +p.rank : null,
        status: !prev || pr != null ? '' : seenBefore.has(k) ? 'RE' : 'NEW' };
    });
    const exits = (prev ? byCategDate[cat][prev] : []).filter(p => !todayKeys.has(keyOf(p)));
    const risers = items.filter(p => p.change > 0).sort((a, b) => b.change - a.change).slice(0, 10);
    const newcomers = items.filter(p => p.status).slice(0, 15);
    const share = {};
    items.forEach(p => { const k = normalizeBrand(p.brand); if (!k) return; (share[k] ||= { name: p.brand, n: 0, best: p.rank }).n++; });
    const shares = Object.values(share).sort((a, b) => b.n - a.n || a.best - b.best).slice(0, 10);
    const tag = p => p.status === 'NEW' ? '<span class="tag t-first">NEW</span>' : '<span class="tag t-other">재진입</span>';
    const prod = p => `<td class="ins-name" title="${escH(p.name)}"><b>${escH(p.brand)}</b> ${escH(p.name)}</td>`;
    const exitBrands = [...new Set(exits.map(p => p.brand_name_raw).filter(Boolean))];
    return `<div class="grid3 ins-grid cat-only" data-cat="${cat}">
      <div class="card">
        <h2>🚀 순위 급상승</h2>
        ${risers.length === 0 ? '<p class="no-data">직전 수집일 대비 상승한 상품이 없어요.</p>' : `<div class="tbl-wrap"><table><thead><tr><th>순위</th><th>변동</th><th>브랜드 · 상품</th></tr></thead><tbody>
        ${risers.map(p => `<tr><td style="white-space:nowrap;">${p.rank}위</td><td><span class="up">▲${p.change}</span></td>${prod(p)}</tr>`).join('')}
        </tbody></table></div>`}
      </div>
      <div class="card">
        <h2>✨ 신규 진입 · 재진입</h2>
        ${newcomers.length === 0 ? '<p class="no-data">오늘 새로 들어온 상품이 없어요.</p>' : `<div class="tbl-wrap"><table><thead><tr><th>순위</th><th></th><th>브랜드 · 상품</th></tr></thead><tbody>
        ${newcomers.map(p => `<tr><td style="white-space:nowrap;">${p.rank}위</td><td>${tag(p)}</td>${prod(p)}</tr>`).join('')}
        </tbody></table></div>`}
        ${exits.length ? `<p style="font-size:12px;color:#999;margin-top:8px;">이탈 ${exits.length}개 · ${exitBrands.slice(0, 6).map(escH).join(', ')}${exitBrands.length > 6 ? ' …' : ''}</p>` : ''}
      </div>
      <div class="card">
        <h2>🏷️ 브랜드 점유 <span style="font-weight:400;font-size:12px;color:#888;">TOP100 내 상품 수</span></h2>
        ${shares.map(b => `<div class="share-row"><span class="nm" title="${escH(b.name)}">${escH(b.name)}</span><span class="bar"><i style="width:${Math.min(100, b.n / shares[0].n * 100)}%"></i></span><span class="ct">${b.n}개</span></div>`).join('')}
      </div>
    </div>`;
  }

  return `<!DOCTYPE html>
<html lang="ko">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>올리브영 랭킹 대시보드</title>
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
.ins-grid .tag{white-space:nowrap;}
.ins-name{max-width:260px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;}
.share-row{display:flex;align-items:center;gap:8px;margin-bottom:6px;font-size:12px;}
.share-row .nm{width:110px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;font-weight:600;}
.share-row .bar{flex:1;background:#f0f0f0;border-radius:6px;height:12px;overflow:hidden;}
.share-row .bar i{display:block;height:100%;background:#40916c;border-radius:6px;}
.share-row .ct{width:34px;text-align:right;color:#555;}
@media(max-width:768px){.ins-grid{grid-template-columns:1fr !important;}}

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
</style>
</head>
<body>
<header>
  <div class="hd-in">
    <div class="hd-brand">
      <div class="hd-logo"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#0F3D2A" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 19V10"/><path d="M10 19V5"/><path d="M16 19v-6"/><path d="M21 19H3"/></svg></div>
      <div>
        <h1>올리브영 랭킹 대시보드</h1>
        <div class="hd-meta"><span>기준 <b>${latestDate}</b></span><span>수집 <b>${allDates.length}</b>일</span><span>카테고리 <b>${categories.length}</b>개</span></div>
      </div>
    </div>
    <div class="hd-nav">
      <nav class="seg" aria-label="플랫폼"><a href="index.html" class="on">국내 올리브영</a><a href="musinsa.html">무신사</a><a href="global.html">글로벌</a></nav>
      <a class="hd-btn" href="data.html"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 21h14"/></svg><span class="hd-btn-t">Raw 데이터</span></a>
    </div>
  </div>
</header>

<div class="tabbar">
  <nav class="cat-tabs" aria-label="카테고리">
    <button class="cat-tab active" onclick="switchCat('all',this)">전체</button>
    ${categories.map(c => `<button class="cat-tab" onclick="switchCat('${c}',this)">${catLabels[c]||c}</button>`).join('')}
    <span class="tab-sep"></span>
    <button class="cat-tab" onclick="switchCat('event',this)">이벤트 이력</button>
    <button class="cat-tab" onclick="switchCat('keyword',this)">키워드 검색</button>
  </nav>
</div>

<div class="wrap">

  <!-- 키워드 인사이트: 월 선택 바 -->
  <div id="kw-month-bar" class="kw-month-bar">
    <b>키워드 인사이트</b><span>기간</span>
    <select id="kw-month-sel" onchange="renderKeywords(this.value)">
      ${kwMonths.slice().reverse().map(m => {
        const [y,mo] = m.split('-');
        return `<option value="${m}"${m===kwLatestMonth?' selected':''}>${y}년 ${+mo}월</option>`;
      }).join('')}
    </select>
    <span class="kw-hint">상품명 언급 빈도(해당 월 등장 상품 수)</span>
  </div>

  <!-- 키워드 인사이트: 카테고리별 카드 (내용은 renderKeywords()가 채움) -->
  ${categories.map(cat => `<div class="card cat-section kw-card" data-cat="${cat}">
    <h2>${catLabels[cat]||cat} 키워드 인사이트</h2>
    <div class="kw-types" id="kwtypes-${cat}"></div>
  </div>`).join('')}

  <!-- 오늘의 변화 (개별 카테고리 탭) + TOP10 (카테고리별) -->
  ${categories.map(cat => {
    const todaySnaps  = byCategDate[cat]?.[latestDate] || [];
    const top10 = todaySnaps.slice(0, 10);
    const isTrue = v => v === true || v === 'true';
    const esc = t => String(t ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/"/g,'&quot;');

    // ── 오늘의 변화 요약 수치 ──
    const ch = (todayChanges || []).filter(c => c._category === cat);
    const newOnes = ch.filter(c => isTrue(c.is_new_entry));
    const reOnes  = newOnes.filter(c => isTrue(c.is_reentry));
    const risers  = ch.filter(c => c.rank_change !== '' && c.rank_change != null && +c.rank_change > 0)
                      .sort((a, b) => +b.rank_change - +a.rank_change);
    const top = risers[0];
    const discs = top10.filter(p => p.price_discount_rate).map(p => ({ b: p.brand_name_raw, r: +p.price_discount_rate }));
    const avgDisc = discs.length ? discs.reduce((s, d) => s + d.r, 0) / discs.length : null;
    const maxD = discs.reduce((m, d) => (!m || d.r > m.r) ? d : m, null);
    const minD = discs.reduce((m, d) => (!m || d.r < m.r) ? d : m, null);
    const pct = r => Math.round(r * 100) + '%';
    const pickCnt = top10.filter(p => /올영픽/.test(p.product_name_raw || '')).length;
    const cnt = (re, f) => top10.filter(p => re.test(f(p) || '')).length;
    const noPrev = ch.length === 0;
    const kpis = [
      { l: 'TOP100 신규 진입', v: noPrev ? '—' : newOnes.length, u: noPrev ? '' : '개 상품',
        s: noPrev ? '전일 데이터 없음' : '첫 등장 ' + (newOnes.length - reOnes.length) + ' · 재진입 ' + reOnes.length },
      { l: '최대 급상승', v: top ? '▲' + (+top.rank_change) : '—', u: top ? '위' : '', up: !!top,
        s: top ? esc(top._brand_name) + ' · ' + top.yesterday_rank + '위 → ' + top.today_rank + '위' : (noPrev ? '전일 데이터 없음' : '상승한 상품 없음') },
      { l: 'TOP10 평균 할인율', v: avgDisc == null ? '—' : (Math.round(avgDisc * 1000) / 10).toFixed(1), u: avgDisc == null ? '' : '%',
        s: maxD ? '최대 ' + pct(maxD.r) + ' ' + esc(maxD.b) + ' · 최소 ' + pct(minD.r) + ' ' + esc(minD.b) : '할인 정보 없음' },
      { l: 'TOP10 올영픽 상품', v: pickCnt, u: '/ ' + top10.length,
        s: '쿠폰 ' + cnt(/쿠폰/, p => p.badges) + ' · 증정 ' + cnt(/증정/, p => p.badges) + ' · 1+1 ' + cnt(/1\+1/, p => p.product_name_raw) },
    ];

    // ── 상품명 앞 [태그] 분리 ──
    const tagCls = t => /올영픽/.test(t) ? 'ptag-pick' : /PICK/i.test(t) ? 'ptag-model' : /1\+1|특가|오특/.test(t) ? 'ptag-deal'
      : /에디션|콜라보|컬래버|한정/.test(t) ? 'ptag-ed' : '';
    const splitName = (full, brand) => {
      let name = full || '';
      const tags = [];
      const m = name.match(/^\[([^\]]+)\]\s*/);
      if (m) { name = name.slice(m[0].length); m[1].split(/[\/ㅣ|]/).map(x => x.trim()).filter(Boolean).slice(0, 3).forEach(t => tags.push(t)); }
      if (brand && name.indexOf(brand + ' ') === 0) name = name.slice(brand.length + 1);
      return { name, tags };
    };

    return `<div class="cat-section cat-only" data-cat="${cat}">
      <div class="sec-h">오늘의 변화 <span>${catLabels[cat]||cat} · 전일 대비</span></div>
      <div class="kpi-grid">${kpis.map(k => `<div class="kpi"><span class="kpi-l">${k.l}</span>
        <span class="kpi-v${k.up ? ' up' : ''}">${k.v}${k.u ? `<small>${k.u}</small>` : ''}</span>
        <span class="kpi-s">${k.s}</span></div>`).join('')}</div>
    </div>
    <div class="cat-section" data-cat="${cat}">
      <div class="card flush">
        <h2>${catLabels[cat]||cat} 오늘 TOP <span class="top-n">10</span><span class="sub">${latestDate} 수집 · 판매가 기준</span></h2>
        <div class="tbl-wrap"><table class="top-tbl">
        <colgroup><col style="width:68px"><col><col style="width:112px"><col style="width:68px"><col style="width:220px"></colgroup>
        <thead><tr><th>순위</th><th>상품</th><th class="th-r">판매가</th><th class="th-r">할인</th><th>혜택</th></tr></thead><tbody>
        ${todaySnaps.slice(0,100).map(p => {
          const rc  = +p.rank === 1 ? 'r1' : +p.rank === 2 ? 'r2' : +p.rank === 3 ? 'r3' : 'rn';
          const disc = p.price_discount_rate ? Math.round(+p.price_discount_rate*100)+'%' : '-';
          const badges = (p.badges||'').split(',').map(b => b.trim()).filter(Boolean).map(b => {
            const cls = b==='오특'?'t-otuk':b==='세일'?'t-sale':b==='쿠폰'?'t-coupon':b==='오늘드림'?'t-today':'t-other';
            return `<span class="tag ${cls}">${b}</span>`;
          }).join('');
          const { name, tags } = splitName(p.product_name_raw, p.brand_name_raw);
          return `<tr class="${+p.rank > 10 ? 'rank-rest' : ''}">
            <td><span class="rb ${rc}">${p.rank}</span></td>
            <td class="p-cell"><div class="p-top"><a href="#" class="p-brand" onclick="selectBrand('${cat}','${p.brand_name_raw.replace(/\\/g,'\\\\').replace(/'/g,"\\'")}');return false;">${p.brand_name_raw}</a>${tags.map(t => `<span class="ptag ${tagCls(t)}">${esc(t)}</span>`).join('')}</div>
              <span class="p-name" title="${esc(p.product_name_raw)}">${esc(name)}</span></td>
            <td class="c-price">${p.sale_price ? (+p.sale_price).toLocaleString()+'<small>원</small>' : '-'}</td>
            <td class="c-disc">${disc}</td>
            <td>${badges}</td>
          </tr>`;
        }).join('')}
        </tbody></table></div>
      </div>
      ${insightCards(cat)}
    </div>`;
  }).join('')}

  <!-- 순위 추이 차트 (카테고리별) -->
  ${categories.map(cat => {
    const catDates = allDates.filter(d => byCategDate[cat]?.[d]);
    const recentDates = catDates.slice(-14);
    const topBrands = (byCategDate[cat]?.[latestDate] || []).slice(0,10).map(p => p.brand_name_raw);
    const colors = ['#1F6F4A','#2F6FDB','#F2622E','#8B5CF6','#0E9F9E','#C99700','#DB2777','#64748B','#7FB800','#9A3412'];
    const chartDatasets = topBrands.map((brand, i) => ({
      label: brand,
      data: recentDates.map(d => brandHistory[cat]?.[brand]?.[d]?.rank ?? null),
      borderColor: colors[i % colors.length],
      backgroundColor: colors[i % colors.length],
      borderWidth: 2, tension: 0.3, spanGaps: true, pointRadius: 3, pointHoverRadius: 5,
    }));

    return `<div class="card cat-section cat-only" data-cat="${cat}">
      <h2>${catLabels[cat]||cat} TOP10 순위 추이<span class="sub">최근 14일 · 위로 갈수록 상위</span></h2>
      ${recentDates.length < 2
        ? '<p class="no-data">데이터가 2일 이상 쌓이면 차트가 표시됩니다.</p>'
        : `<div class="chart-wrap"><canvas id="rankChart-${cat}"></canvas></div>`
      }
      <script>
      (function(){
        if(${recentDates.length} < 2) return;
        new Chart(document.getElementById('rankChart-${cat}'), {
          type:'line',
          data:{ labels:${JSON.stringify(recentDates)}, datasets:${JSON.stringify(chartDatasets)} },
          options:{
            responsive:true, maintainAspectRatio:false,
            scales:{
              y:{ reverse:true, min:1, ticks:{stepSize:1,color:'#6B756F'}, grid:{color:'#EEF1ED'}, border:{display:false}, title:{display:true,text:'순위',color:'#6B756F'} },
              x:{ ticks:{color:'#6B756F'}, grid:{display:false} }
            },
            plugins:{
              legend:{position:window?.innerWidth<600?'bottom':'right',labels:{font:{size:12,family:'Inter, Noto Sans KR'},color:'#14201A',boxWidth:10,boxHeight:10,usePointStyle:true,pointStyle:'rectRounded'}},
              tooltip:{callbacks:{label:c=>c.dataset.label+': '+c.raw+'위'}}
            }
          }
        });
      })();
      </script>
    </div>`;
  }).join('')}

  <!-- 이벤트 이력 -->
  <div id="event-section" style="display:none;">
    <div class="card full">
      <h2>이벤트 이력<span class="sub">행사·프로모션 진행 상품을 상품명·배지로 감지해 정리</span></h2>
      <div class="ev-summary">
        ${EVENT_DEFS.map(def => `<div class="ev-stat ev-${def.key}"><span class="ev-lbl">${def.label}</span><b>${eventProductSet[def.key].size.toLocaleString()}</b><span class="ev-u">누적 고유 상품</span></div>`).join('')}
      </div>
      <p class="cap" style="margin:14px 0 0;">숫자 = 수집 시작 이후 해당 이벤트로 등장한 누적 고유 상품 수 · 아래 유형별로 날짜(수집일)별 진행 이력을 확인하세요.</p>
    </div>

    ${EVENT_DEFS.map(def => {
      const byDate = eventData[def.key];
      const dates = Object.keys(byDate).sort().reverse();
      return `<div class="card full">
        <h2>${def.label}<span class="sub">누적 ${eventProductSet[def.key].size.toLocaleString()}개 상품 · ${dates.length}일 진행</span></h2>
        ${dates.length === 0
          ? '<p class="no-data">아직 감지된 이력이 없어요.</p>'
          : dates.map((d,i) => {
              const items = byDate[d];
              const shown = items.slice(0, EVENT_CAP);
              const more  = items.length - shown.length;
              return `<details style="margin-bottom:8px;" ${i===0?'open':''}>
                <summary class="ev-summary-row">
                  <span class="num">${d}</span>
                  <span style="font-size:13px;font-weight:500;color:#4A5650;"><b style="color:#14201A">${items.length}</b>개 상품</span>
                </summary>
                <div class="tbl-wrap" style="margin-top:8px;"><table><thead><tr><th>카테고리</th><th>브랜드</th><th>상품명</th><th>순위</th></tr></thead><tbody>
                ${shown.map(it => `<tr>
                  <td style="white-space:nowrap;">${catLabels[it.cat]||it.cat}</td>
                  <td style="white-space:nowrap;">${it.brand}</td>
                  <td style="max-width:280px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;" title="${(it.product||'').replace(/"/g,'&quot;')}">${it.product}</td>
                  <td>${it.rank}위</td>
                </tr>`).join('')}
                </tbody></table></div>
                ${more > 0 ? `<p class="cap" style="padding:8px 2px 0;">외 ${more}개 상품</p>` : ''}
              </details>`;
            }).join('')
        }
      </div>`;
    }).join('')}
  </div>

  <!-- 키워드 검색 -->
  <div id="keyword-search-section">
    <div class="card full">
      <h2>키워드 검색</h2>
      <p class="cap" style="margin-bottom:14px;">제품명 또는 브랜드명으로 검색 · 기간을 선택하면 해당 구간 통계로 재계산됩니다.</p>
      <div class="kw-input-wrap">
        <input id="kw-input" type="text" placeholder="검색어를 입력하세요...  예: 앰플, 선크림, 이니스프리" oninput="kwSearch()">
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
          <input type="date" id="kw-from" onchange="kwSetCustom()">
          <span class="kw-date-sep">~</span>
          <input type="date" id="kw-to" onchange="kwSetCustom()">
        </div>
      </div>
      <div id="kw-results"><p class="kw-empty">검색어를 입력하면 결과가 표시됩니다.</p></div>
    </div>
  </div>

  <!-- 브랜드 분석 -->
  <div class="card full" id="brand-analysis-card">
    <h2>브랜드별 상세 분석</h2>
    <div class="brand-select-area">
      <span style="font-size:13px;font-weight:600;color:#4A5650;">카테고리</span>
      <select id="brand-cat-sel" onchange="refreshBrandList()">
        ${categories.map(c => `<option value="${c}">${catLabels[c]||c}</option>`).join('')}
      </select>
      <span style="font-size:13px;font-weight:600;color:#4A5650;">브랜드</span>
      <select id="brand-sel" onchange="showBrandDetail()">
        <option value="">-- 브랜드를 선택하세요 --</option>
      </select>
    </div>

    <div id="brand-detail" class="brand-detail">
      <div class="grid2" style="margin-bottom:14px;">
        <div>
          <p class="cap">순위 추이 (숫자가 작을수록 상위)</p>
          <div class="chart-wrap2"><canvas id="brandRankChart"></canvas></div>
        </div>
        <div>
          <p class="cap">가격 추이 (판매가)</p>
          <div class="chart-wrap2"><canvas id="brandPriceChart"></canvas></div>
        </div>
      </div>
      <div id="brand-products-wrap"></div>
    </div>
  </div>


</div>

<script>
// ── 데이터 ────────────────────────────────────────────────────────
// BRAND_HISTORY: 전 기간 순위·가격 요약 (브랜드 차트용)
const BRAND_HISTORY = ${JSON.stringify(D.brandHistory)};
const ALL_DATES     = ${JSON.stringify(D.allDates)};
const CAT_LABELS    = ${JSON.stringify(D.catLabels)};
const PRODUCT_SUMMARY = ${JSON.stringify(productSummary)};
// 키워드 인사이트: 월별 × 카테고리 × 유형 집계 데이터
const KEYWORD_BY_MONTH = ${JSON.stringify(keywordByMonth)};
const KW_TYPES = ${JSON.stringify(KW_TYPES)};
const KW_CATS  = ${JSON.stringify(categories)};
// 카테고리별 전체 기간 브랜드 이름 목록 (순위 이탈 브랜드 포함)
const BRAND_NAMES_BY_CAT = ${JSON.stringify((() => {
  const out = {};
  categories.forEach(cat => {
    const names = new Set();
    Object.values(byCategDate[cat] || {}).forEach(daySnaps =>
      daySnaps.forEach(p => { if (p.brand_name_raw) names.add(p.brand_name_raw); })
    );
    out[cat] = [...names].sort();
  });
  return out;
})())};
// 오늘 스냅샷만 (브랜드 상세 분석 상품 목록용)
const TODAY_SNAPS = ${JSON.stringify((() => {
  const out = {};
  categories.forEach(cat => {
    out[cat] = (byCategDate[cat]?.[latestDate] || []).map(p => ({
      rank: p.rank,
      brand_name_raw: p.brand_name_raw,
      product_name_raw: p.product_name_raw,
      sale_price: p.sale_price,
      list_price: p.list_price,
      price_discount_rate: p.price_discount_rate,
      badges: p.badges,
      has_otuk: p.has_otuk,
      is_sold_out: p.is_sold_out,
    }));
  });
  return out;
})())};

// ── 카테고리 탭 전환 ──────────────────────────────────────────────
let currentCat = 'all';
function switchCat(cat, btn) {
  currentCat = cat;

  // 탭 버튼 active 상태
  document.querySelectorAll('.cat-tab').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');

  // 특수 탭(키워드 검색 / 이벤트 이력) 처리
  const kwSection = document.getElementById('keyword-search-section');
  const kwMonthBar = document.getElementById('kw-month-bar');
  const eventSection = document.getElementById('event-section');
  const mainCards = ['brand-analysis-card'];
  if (cat === 'keyword' || cat === 'event') {
    document.querySelectorAll('[data-cat]').forEach(el => el.style.display = 'none');
    mainCards.forEach(id => { const el=document.getElementById(id); if(el) el.style.display='none'; });
    if (kwMonthBar) kwMonthBar.style.display = 'none';
    document.body.classList.remove('show-rest');
    kwSection.style.display    = (cat === 'keyword') ? 'block' : 'none';
    if (eventSection) eventSection.style.display = (cat === 'event') ? '' : 'none';
    if (cat === 'keyword') document.getElementById('kw-input').focus();
    return;
  }

  // 일반 탭: 특수 섹션 숨기기
  kwSection.style.display = 'none';
  if (eventSection) eventSection.style.display = 'none';
  mainCards.forEach(id => { const el=document.getElementById(id); if(el) el.style.display=''; });
  if (kwMonthBar) kwMonthBar.style.display = '';

  // 전체 탭 = TOP10만 / 개별 카테고리 탭 = TOP100 표시
  const showRest = cat !== 'all';
  document.body.classList.toggle('show-rest', showRest);
  document.querySelectorAll('.top-n').forEach(el => { el.textContent = showRest ? '100' : '10'; });

  // data-cat 속성이 있는 모든 요소 표시/숨김
  // (cat-only 요소는 개별 카테고리 탭에서만 표시 — 전체 탭에서는 숨김)
  document.querySelectorAll('[data-cat]').forEach(el => {
    const matchCat  = (cat === 'all' || cat === el.dataset.cat);
    const hideInAll = (cat === 'all' && el.classList.contains('cat-only'));
    el.style.display = (matchCat && !hideInAll) ? '' : 'none';
  });

  // 브랜드 드롭다운 카테고리 동기화
  if (cat !== 'all') {
    document.getElementById('brand-cat-sel').value = cat;
    refreshBrandList();
  }
}

// 초기 상태: 기본 탭이 '전체'이므로 cat-only(순위 추이 차트) 숨김.
// (차트는 로드 시 가시 상태로 생성되어 크기가 정상 계산된 뒤 여기서 숨겨지므로,
//  이후 카테고리 탭에서 다시 보일 때 레이아웃이 깨지지 않는다.)
document.querySelectorAll('.cat-only').forEach(el => { el.style.display = 'none'; });

// ── 키워드 인사이트: 선택 월의 카테고리별 카드 렌더링 ──────────────
const KW_TYPE_CLASS = { '제품':'prod', '성분':'ingr', '효능':'effi', '마케팅':'mkt' };
function renderKeywords(month) {
  const perCat = KEYWORD_BY_MONTH[month] || {};
  KW_CATS.forEach(cat => {
    const box = document.getElementById('kwtypes-' + cat);
    if (!box) return;
    const byType = perCat[cat] || {};
    const hasAny = KW_TYPES.some(t => (byType[t] || []).length > 0);
    if (!hasAny) {
      box.innerHTML = '<p class="no-data" style="grid-column:1/-1;">이 달 추출된 키워드가 없어요.</p>';
      return;
    }
    box.innerHTML = KW_TYPES.map(type => {
      const rows = byType[type] || [];
      const chips = rows.length === 0
        ? '<span class="no-data" style="font-size:12px;">-</span>'
        : rows.map(r => '<span class="kw-chip">' + r.word + '<b>' + r.count + '</b></span>').join('');
      return '<div class="kw-type kw-' + KW_TYPE_CLASS[type] + '"><div class="kw-type-h kw-t-' + KW_TYPE_CLASS[type] + '"><span>' + type + '</span></div>' + chips + '</div>';
    }).join('');
  });
}
// 초기 렌더: 최신 월
(function(){ const sel = document.getElementById('kw-month-sel'); if (sel && sel.value) renderKeywords(sel.value); })();

// ── 키워드 검색 ───────────────────────────────────────────────────
const KW_CAT_TAG = ${JSON.stringify(Object.fromEntries(D.categories.map(c => [c, [CAT_TAG_CLASS[c] || 'kw-tag-skin', D.catLabels[c] || c]])))};

// 날짜 범위 상태
let kwDateFrom = '';
let kwDateTo   = '';

// 슬라이서 초기화: 날짜 input 범위 설정 + 기본값 전체
(function initSlicer() {
  const dates = ALL_DATES;
  if (!dates.length) return;
  const min = dates[0];
  const max = dates[dates.length - 1];
  const fromEl = document.getElementById('kw-from');
  const toEl   = document.getElementById('kw-to');
  fromEl.min = toEl.min = min;
  fromEl.max = toEl.max = max;
  fromEl.value = min;
  toEl.value   = max;
  kwDateFrom = min;
  kwDateTo   = max;
})();

function kwSetPeriod(days, btn) {
  document.querySelectorAll('.kw-period').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');

  const dates = ALL_DATES;
  if (!dates.length) return;
  const max = dates[dates.length - 1];
  let min;
  if (days === 0) {
    min = dates[0];
  } else {
    const cutoff = new Date(max);
    cutoff.setDate(cutoff.getDate() - (days - 1));
    const cutStr = cutoff.toISOString().slice(0, 10);
    min = dates.find(d => d >= cutStr) || dates[0];
  }
  kwDateFrom = min;
  kwDateTo   = max;
  document.getElementById('kw-from').value = min;
  document.getElementById('kw-to').value   = max;
  kwSearch();
}

function kwSetCustom() {
  const from = document.getElementById('kw-from').value;
  const to   = document.getElementById('kw-to').value;
  if (!from || !to) return;
  kwDateFrom = from;
  kwDateTo   = to <= from ? from : to;
  document.querySelectorAll('.kw-period').forEach(b => b.classList.remove('active'));
  kwSearch();
}

function kwComputeStats(product) {
  const entries = Object.entries(product.byDate)
    .filter(([d]) => d >= kwDateFrom && d <= kwDateTo);
  const ranks  = entries.map(([,v]) => v.rank ).filter(v => v != null);
  const prices = entries.map(([,v]) => v.price).filter(v => v != null);
  const dates  = entries.map(([d]) => d).sort();
  if (!dates.length) return null;
  return {
    avg_rank:   ranks.length  ? Math.round(ranks.reduce((a,b)=>a+b,0)/ranks.length*10)/10 : null,
    best_rank:  ranks.length  ? Math.min(...ranks)  : null,
    worst_rank: ranks.length  ? Math.max(...ranks)  : null,
    avg_price:  prices.length ? Math.round(prices.reduce((a,b)=>a+b,0)/prices.length) : null,
    min_price:  prices.length ? Math.min(...prices) : null,
    max_price:  prices.length ? Math.max(...prices) : null,
    count:      dates.length,
    first_date: dates[0],
    last_date:  dates[dates.length-1],
  };
}

function kwSearch() {
  const q         = document.getElementById('kw-input').value.trim().toLowerCase();
  const meta      = document.getElementById('kw-meta');
  const container = document.getElementById('kw-results');

  if (!q) {
    meta.textContent = '';
    container.innerHTML = '<p class="kw-empty">검색어를 입력하면 결과가 표시됩니다.</p>';
    return;
  }

  const matched = PRODUCT_SUMMARY.filter(p =>
    (p.product_name||'').toLowerCase().includes(q) ||
    (p.brand_name||'').toLowerCase().includes(q)
  );

  // 기간 필터 적용 후 통계 계산
  const results = matched
    .map(p => ({ ...p, stats: kwComputeStats(p) }))
    .filter(p => p.stats !== null)
    .sort((a, b) => (a.stats.avg_rank||999) - (b.stats.avg_rank||999));

  meta.textContent = results.length ? results.length + '개 제품' : '';

  if (results.length === 0) {
    container.innerHTML = '<p class="kw-empty">"' + q.replace(/</g,'&lt;') + '" 검색 결과가 없습니다.</p>';
    return;
  }

  const escH = t => String(t ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/"/g,'&quot;');
  const hl = t => {
    const raw = String(t || ''); const i = raw.toLowerCase().indexOf(q);
    return i < 0 ? escH(raw) : escH(raw.slice(0, i)) + '<mark class="kw-hl">' + escH(raw.slice(i, i + q.length)) + '</mark>' + escH(raw.slice(i + q.length));
  };
  const won = v => v != null ? v.toLocaleString() : '-';
  const rows = results.map(p => {
    const s = p.stats;
    const [tagCls, tagLabel] = KW_CAT_TAG[p.category] || ['kw-tag-skin', p.category];
    return '<tr>' +
      '<td style="overflow:hidden;"><div class="p-top"><span class="kw-tag ' + tagCls + '">' + tagLabel + '</span>' +
        '<span class="p-brand">' + hl(p.brand_name || '-') + '</span></div>' +
        '<span class="p-name" title="' + escH(p.product_name) + '">' + hl(p.product_name || '-') + '</span></td>' +
      '<td><span class="kw-main">' + (s.avg_rank != null ? s.avg_rank + '<small>위</small>' : '-') + '</span>' +
        '<span class="kw-sub">최고 <b>' + (s.best_rank ?? '-') + '</b> – 최저 ' + (s.worst_rank ?? '-') + '</span></td>' +
      '<td><span class="kw-main">' + won(s.avg_price) + '<small>원</small></span>' +
        '<span class="kw-sub">' + won(s.min_price) + ' – ' + won(s.max_price) + '</span></td>' +
      '<td><span class="kw-main">' + s.count + '<small>일</small></span>' +
        '<span class="kw-sub">' + (s.first_date || '-') + ' – ' + (s.last_date || '-') + '</span></td>' +
    '</tr>';
  }).join('');

  container.innerHTML =
    '<div class="tbl-wrap"><table class="kw-tbl">' +
    '<colgroup><col><col style="width:180px"><col style="width:190px"><col style="width:220px"></colgroup>' +
    '<thead><tr><th>상품</th><th>순위 <span style="font-weight:400">평균 · 최고–최저</span></th>' +
    '<th>가격 <span style="font-weight:400">평균 · 최저–최고</span></th>' +
    '<th>노출 <span style="font-weight:400">일수 · 첫–마지막</span></th></tr></thead>' +
    '<tbody>' + rows + '</tbody>' +
    '</table></div>';
}

// ── 날짜 히스토리 탭 ─────────────────────────────────────────────
function showHistDate(cat, date, btn) {
  btn.closest('.card').querySelectorAll('[id^="hist-'+cat+'-"]').forEach(el => el.style.display = 'none');
  btn.closest('.card').querySelectorAll('.date-btn').forEach(b => b.classList.remove('active'));
  document.getElementById('hist-' + cat + '-' + date).style.display = 'block';
  btn.classList.add('active');
}

// ── 브랜드 선택 ───────────────────────────────────────────
function refreshBrandList() {
  const cat = document.getElementById('brand-cat-sel').value;
  const brands = BRAND_NAMES_BY_CAT[cat] || [];
  const sel = document.getElementById('brand-sel');
  sel.innerHTML = '<option value="">-- 브랜드를 선택하세요 --</option>' +
    brands.map(b => '<option value="' + b.replace(/"/g, '&quot;') + '">' + b + '</option>').join('');
  document.getElementById('brand-detail').classList.remove('show');
}

// ── 브랜드 상세 표시 ─────────────────────────────────────────────
let rankChart = null, priceChart = null;

function selectBrand(cat, brand) {
  document.getElementById('brand-cat-sel').value = cat;
  refreshBrandList();
  document.getElementById('brand-sel').value = brand;
  showBrandDetail();
  document.getElementById('brand-analysis-card').scrollIntoView({ behavior: 'smooth' });
}

function showBrandDetail() {
  const cat    = document.getElementById('brand-cat-sel').value;
  const brand  = document.getElementById('brand-sel').value;
  const detail = document.getElementById('brand-detail');

  if (!brand) { detail.classList.remove('show'); return; }

  const history = BRAND_HISTORY[cat]?.[brand] || {};
  const dates   = ALL_DATES.filter(d => history[d]);
  const ranks   = dates.map(d => history[d].rank);
  const prices  = dates.map(d => history[d].price);

  // 순위 차트
  if (rankChart) rankChart.destroy();
  rankChart = new Chart(document.getElementById('brandRankChart'), {
    type: 'line',
    data: {
      labels: dates,
      datasets: [{
        label: brand + ' 순위',
        data: ranks,
        borderColor: '#1F6F4A', backgroundColor: 'rgba(31,111,74,.10)',
        borderWidth: 2, tension: 0.3, pointRadius: 3, fill: true,
      }]
    },
    options: {
      responsive: true, maintainAspectRatio: false,
      scales: {
        y: { reverse: true, min: 1, title: { display: true, text: '순위' }, ticks: { stepSize: 1 } },
        x: { title: { display: true, text: '날짜' } }
      },
      plugins: { legend: { display: false }, tooltip: { callbacks: { label: c => c.raw + '위' } } }
    }
  });

  // 가격 차트
  if (priceChart) priceChart.destroy();
  priceChart = new Chart(document.getElementById('brandPriceChart'), {
    type: 'line',
    data: {
      labels: dates,
      datasets: [{
        label: brand + ' 판매가',
        data: prices,
        borderColor: '#D93F26', backgroundColor: 'rgba(217,63,38,.08)',
        borderWidth: 2, tension: 0.3, pointRadius: 3, fill: true,
      }]
    },
    options: {
      responsive: true, maintainAspectRatio: false,
      scales: {
        y: { title: { display: true, text: '가격 (원)' },
          ticks: { callback: v => v.toLocaleString() + '원' } },
        x: { title: { display: true, text: '날짜' } }
      },
      plugins: { legend: { display: false },
        tooltip: { callbacks: { label: c => (c.raw||0).toLocaleString() + '원' } }
      }
    }
  });

  // 해당 브랜드 상품 테이블
  const brandProds = (TODAY_SNAPS[cat] || []).filter(p => p.brand_name_raw === brand);

  const tableHtml = brandProds.length === 0 ? '<p class="no-data">오늘 랭킹에 없음</p>' :
    '<p class="cap">오늘 랭킹 상품</p>' +
    '<div class="tbl-wrap"><table><thead><tr><th>순위</th><th>상품명</th><th>정가</th><th>판매가</th><th>할인율</th><th>배지</th></tr></thead><tbody>' +
    brandProds.map(p => {
      const disc = p.price_discount_rate ? Math.round(+p.price_discount_rate*100)+'%' : '-';
      const badges = (p.badges||'').split(',').filter(Boolean).map(b => {
        const cls = b==='오특'?'t-otuk':b==='세일'?'t-sale':b==='쿠폰'?'t-coupon':b==='오늘드림'?'t-today':'t-other';
        return '<span class="tag '+cls+'">'+b+'</span>';
      }).join('');
      return '<tr><td>'+p.rank+'위</td><td>'+p.product_name_raw+'</td><td>'+
        (p.list_price?(+p.list_price).toLocaleString()+'원':'-')+'</td><td>'+
        (p.sale_price?(+p.sale_price).toLocaleString()+'원':'-')+'</td><td>'+disc+'</td><td>'+badges+'</td></tr>';
    }).join('') + '</tbody></table></div>';

  document.getElementById('brand-products-wrap').innerHTML = tableHtml;
  detail.classList.add('show');
}

// 초기화: 브랜드 목록 로드
refreshBrandList();
</script>
</body>
</html>`;
}

// ── Raw 데이터 페이지 생성 ─────────────────────────────────────────────
// ── Raw 데이터 페이지용 압축 직렬화 ───────────────────────────────
// 표·다운로드에 쓰는 열만 남기고, 행을 [값, 값, ...] 배열로 담는다.
// 상품 URL은 추적 파라미터를 버리고 goodsNo만 남긴다(페이지에서 다시 붙임).
const SNAP_KEYS = [
  'snapshot_date', 'category', 'rank', 'brand_name_raw', 'product_name_raw',
  'list_price', 'sale_price', 'price_discount_amount', 'price_discount_rate',
  'badges', 'has_otuk', 'is_sold_out', 'product_url',
];
const CHG_KEYS = [
  'snapshot_date', 'brand_key', 'today_rank', 'yesterday_rank', 'rank_change',
  'today_sale_price', 'yesterday_sale_price', 'price_change', 'price_change_rate',
  'is_new_entry', 'is_reentry', 'is_price_changed',
];
const GOODS_URL_PREFIX = 'https://www.oliveyoung.co.kr/store/goods/getGoodsDetail.do?goodsNo=';

function shortGoodsUrl(url) {
  const m = /[?&]goodsNo=([A-Za-z0-9]+)/.exec(url || '');
  return m ? m[1] : url;
}

function compactJson(rows, keys) {
  const packed = rows.map(r => keys.map(k => {
    const v = r[k] === undefined ? null : r[k];
    return k === 'product_url' && v ? shortGoodsUrl(v) : v;
  }));
  // 상품명에 '</script>' 같은 문자열이 있어도 스크립트가 끊기지 않도록 '<' 이스케이프
  return JSON.stringify(packed).replace(/</g, '\\u003c');
}

function buildDataHtml(snaps, changes) {
  const allDates   = [...new Set(snaps.map(r => r.snapshot_date))].sort();
  const categories = [...new Set(snaps.map(r => r.category))];
  const catLabels  = CAT_LABEL;
  const latestDate = allDates[allDates.length - 1] || '';

  const dateOptions    = allDates.map(d => `<option value="${d}">${d}</option>`).join('');
  const catOptions     = categories.map(c => `<option value="${c}">${catLabels[c]||c}</option>`).join('');
  const snapCountLabel = snaps.length.toLocaleString();
  const chgCountLabel  = changes.length.toLocaleString();

  return `<!DOCTYPE html>
<html lang="ko">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Raw 데이터 | 올리브영 랭킹</title>
<script src="https://cdn.sheetjs.com/xlsx-0.20.3/package/dist/xlsx.full.min.js"><\/script>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&family=Noto+Sans+KR:wght@400;500;700;800&display=swap" rel="stylesheet">
<style>
:root{--hd:#0F3D2A;--pri:#1F6F4A;--lime:#C6E86B;--ink:#14201A;--ink2:#4A5650;--ink3:#6B756F;--line:#E4E8E3;--line2:#EEF1ED;--bg:#F5F6F3;--sub:#F7F8F6;--chip:#F1F3EF;}
*{box-sizing:border-box;margin:0;padding:0;}
body{font-family:'Inter','Noto Sans KR','Apple SD Gothic Neo',sans-serif;background:var(--bg);color:var(--ink);-webkit-font-smoothing:antialiased;}
header{background:var(--hd);color:#fff;}
.hd-in{max-width:1400px;margin:0 auto;padding:18px 32px;display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:16px;}
.hd-brand{display:flex;align-items:center;gap:14px;}
.hd-logo{width:40px;height:40px;border-radius:12px;background:var(--lime);display:flex;align-items:center;justify-content:center;flex:none;}
header h1{font-size:20px;font-weight:800;letter-spacing:-.02em;}
.hd-meta{display:flex;gap:14px;flex-wrap:wrap;font-size:12.5px;color:#B9CFC3;margin-top:4px;}
.hd-meta b{color:#fff;font-weight:600;}
.back-btn{display:inline-flex;align-items:center;gap:6px;padding:9px 14px;border-radius:10px;border:1px solid rgba(255,255,255,.28);color:#fff;font-size:13px;font-weight:600;text-decoration:none;white-space:nowrap;}
.back-btn:hover{background:rgba(255,255,255,.08);}
.wrap{max-width:1400px;margin:0 auto;padding:24px 32px 40px;}
.tabs{display:flex;gap:4px;margin-bottom:16px;border-bottom:1px solid var(--line);overflow-x:auto;}
.tab-btn{flex:none;background:none;border:0;border-bottom:2px solid transparent;padding:12px 12px 11px;font:inherit;font-size:14px;color:var(--ink2);cursor:pointer;white-space:nowrap;}
.tab-btn.active{color:var(--hd);font-weight:800;border-bottom-color:var(--hd);}
.tab-btn span{font-size:12.5px;color:var(--ink3);font-weight:500;margin-left:4px;font-variant-numeric:tabular-nums;}
.controls{background:#fff;border:1px solid var(--line);border-radius:14px;padding:12px 16px;margin-bottom:12px;display:flex;gap:10px;flex-wrap:wrap;align-items:center;}
.controls select,.controls input[type=text]{padding:8px 10px;border-radius:8px;border:1px solid #D5DBD4;font:inherit;font-size:13px;cursor:pointer;background:#fff;color:var(--ink);}
.controls select:focus,.controls input:focus{outline:2px solid var(--pri);outline-offset:1px;}
.dl-btn{display:inline-flex;align-items:center;gap:6px;padding:8px 14px;border-radius:8px;border:1px solid #D5DBD4;background:#fff;font:inherit;font-size:13px;font-weight:600;cursor:pointer;color:var(--ink);}
.dl-xlsx{background:var(--ink);border-color:var(--ink);color:#fff;}
.dl-btn:hover{filter:brightness(.96);}
.count-badge{margin-left:auto;font-size:13px;color:var(--ink3);font-variant-numeric:tabular-nums;}
.table-wrap{background:#fff;border:1px solid var(--line);border-radius:14px;overflow:auto;max-height:68vh;}
table{width:100%;border-collapse:collapse;font-size:13px;white-space:nowrap;font-variant-numeric:tabular-nums;}
th{background:var(--sub);padding:10px 12px;text-align:left;font-size:12px;font-weight:600;color:var(--ink3);border-bottom:1px solid var(--line);position:sticky;top:0;z-index:1;}
td{padding:9px 12px;border-bottom:1px solid var(--line2);vertical-align:middle;}
tr:hover td{background:#F7FAF6;}
.tag{display:inline-block;padding:2px 8px;border-radius:999px;font-size:11.5px;font-weight:700;}
.t-otuk{background:#FFEDE3;color:#C2410C;}
.t-yes{background:#E5F3EA;color:#1F6F4A;}
.t-no{background:var(--chip);color:var(--ink3);}
.no-data{padding:40px;text-align:center;color:var(--ink3);font-size:13px;}
@media(max-width:768px){.hd-in{padding:14px 16px;}.wrap{padding:16px 12px 32px;}.controls{flex-direction:column;align-items:stretch;}.count-badge{margin-left:0;}}
</style>
</head>
<body>
<header>
  <div class="hd-in">
    <div class="hd-brand">
      <div class="hd-logo"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#0F3D2A" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 21h14"/></svg></div>
      <div>
        <h1>Raw 데이터 다운로드</h1>
        <div class="hd-meta"><span>기준 <b>${latestDate}</b></span><span>스냅샷 <b>${snapCountLabel}</b>행</span><span>변동 <b>${chgCountLabel}</b>행</span></div>
      </div>
    </div>
    <a href="index.html" class="back-btn"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 18-6-6 6-6"/></svg>대시보드</a>
  </div>
</header>

<div class="wrap">
  <div class="tabs">
    <button class="tab-btn active" onclick="switchTab('snapshots',this)">Raw Snapshots<span>${snapCountLabel}행</span></button>
    <button class="tab-btn" onclick="switchTab('changes',this)">Daily Changes<span>${chgCountLabel}행</span></button>
    <button class="tab-btn" onclick="switchTab('otuk',this)">오특 상품만</button>
  </div>

  <div class="controls" id="ctrl-snapshots">
    <select id="snap-date" onchange="renderTable()"><option value="">모든 날짜</option>${dateOptions}</select>
    <select id="snap-cat" onchange="renderTable()"><option value="">모든 카테고리</option>${catOptions}</select>
    <input id="snap-q" type="text" placeholder="브랜드 / 상품명 검색..." oninput="renderTable()" style="min-width:180px;">
    <span class="count-badge" id="snap-count"></span>
    <button class="dl-btn dl-csv" onclick="downloadCSV('snapshots')">CSV</button>
    <button class="dl-btn dl-xlsx" onclick="downloadExcel('snapshots')">Excel</button>
  </div>
  <div class="controls" id="ctrl-changes" style="display:none;">
    <select id="chg-date" onchange="renderTable()"><option value="">모든 날짜</option>${dateOptions}</select>
    <input id="chg-q" type="text" placeholder="브랜드 검색..." oninput="renderTable()" style="min-width:180px;">
    <span class="count-badge" id="chg-count"></span>
    <button class="dl-btn dl-csv" onclick="downloadCSV('changes')">CSV</button>
    <button class="dl-btn dl-xlsx" onclick="downloadExcel('changes')">Excel</button>
  </div>
  <div class="controls" id="ctrl-otuk" style="display:none;">
    <select id="otuk-cat" onchange="renderTable()"><option value="">모든 카테고리</option>${catOptions}</select>
    <span class="count-badge" id="otuk-count"></span>
    <button class="dl-btn dl-csv" onclick="downloadCSV('otuk')">CSV</button>
    <button class="dl-btn dl-xlsx" onclick="downloadExcel('otuk')">Excel</button>
  </div>

  <div class="table-wrap" id="table-area"><p class="no-data">로딩 중...</p></div>
</div>

<script>
// 파일 크기를 줄이기 위해 표에 쓰는 열만, 키 없이 배열로 담고 브라우저에서 객체로 되돌림
// (GitHub 파일 한도 100MB를 넘어 2026-12-07부터 배포가 막혔던 문제 대응)
const SNAP_KEYS = ${JSON.stringify(SNAP_KEYS)};
const CHG_KEYS  = ${JSON.stringify(CHG_KEYS)};
const GOODS_URL = ${JSON.stringify(GOODS_URL_PREFIX)};
function unpack(rows, keys) {
  return rows.map(a => { const o = {}; keys.forEach((k, i) => { o[k] = a[i]; }); return o; });
}
const SNAPS = unpack(${compactJson(snaps, SNAP_KEYS)}, SNAP_KEYS);
SNAPS.forEach(r => { if (r.product_url && !/^https?:/.test(r.product_url)) r.product_url = GOODS_URL + r.product_url; });
const CHANGES = unpack(${compactJson(changes, CHG_KEYS)}, CHG_KEYS);
const CAT_LABELS = ${JSON.stringify(catLabels)};

const SNAP_COLS = [
  {k:'snapshot_date',l:'날짜'},{k:'category',l:'카테고리'},{k:'rank',l:'순위'},
  {k:'brand_name_raw',l:'브랜드'},{k:'product_name_raw',l:'상품명'},
  {k:'list_price',l:'정가'},{k:'sale_price',l:'판매가'},
  {k:'price_discount_amount',l:'할인액'},{k:'price_discount_rate',l:'할인율'},
  {k:'badges',l:'배지'},{k:'has_otuk',l:'오특여부'},{k:'is_sold_out',l:'품절'},
  {k:'product_url',l:'상품URL'},
];
const CHG_COLS = [
  {k:'snapshot_date',l:'날짜'},{k:'brand_key',l:'브랜드키'},
  {k:'today_rank',l:'오늘순위'},{k:'yesterday_rank',l:'전일순위'},{k:'rank_change',l:'순위변동'},
  {k:'today_sale_price',l:'오늘가격'},{k:'yesterday_sale_price',l:'전일가격'},
  {k:'price_change',l:'변동액'},{k:'price_change_rate',l:'변동률'},
  {k:'is_new_entry',l:'신규진입'},{k:'is_reentry',l:'재진입'},{k:'is_price_changed',l:'가격변동'},
];

let currentTab = 'snapshots';

function switchTab(tab, btn) {
  currentTab = tab;
  document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  document.getElementById('ctrl-snapshots').style.display = tab==='snapshots' ? '' : 'none';
  document.getElementById('ctrl-changes').style.display   = tab==='changes'   ? '' : 'none';
  document.getElementById('ctrl-otuk').style.display      = tab==='otuk'      ? '' : 'none';
  renderTable();
}

function boolVal(v) { return v === true || v === 'true'; }

function getFiltered() {
  if (currentTab === 'snapshots') {
    const date = document.getElementById('snap-date').value;
    const cat  = document.getElementById('snap-cat').value;
    const q    = document.getElementById('snap-q').value.toLowerCase();
    return SNAPS.filter(r =>
      (!date || r.snapshot_date === date) &&
      (!cat  || r.category === cat) &&
      (!q    || (r.brand_name_raw||'').toLowerCase().includes(q) || (r.product_name_raw||'').toLowerCase().includes(q))
    );
  } else if (currentTab === 'changes') {
    const date = document.getElementById('chg-date').value;
    const q    = document.getElementById('chg-q').value.toLowerCase();
    return CHANGES.filter(r =>
      (!date || r.snapshot_date === date) &&
      (!q    || (r.brand_key||'').toLowerCase().includes(q))
    );
  } else {
    const cat = document.getElementById('otuk-cat').value;
    return SNAPS.filter(r =>
      boolVal(r.has_otuk) && (!cat || r.category === cat)
    ).sort((a,b) => a.snapshot_date < b.snapshot_date ? 1 : a.snapshot_date > b.snapshot_date ? -1 : +a.rank - +b.rank);
  }
}

function getCols() { return currentTab === 'changes' ? CHG_COLS : SNAP_COLS; }

function fmtCell(k, v) {
  if (v === null || v === undefined) return '—';
  const boolKeys = ['has_otuk','is_sold_out','is_new_entry','is_reentry','is_price_changed'];
  if (boolKeys.includes(k)) {
    const yes = boolVal(v);
    if (k==='has_otuk' && yes) return '<span class="tag t-otuk">오특</span>';
    return '<span class="tag '+(yes?'t-yes':'t-no')+'">'+(yes?'예':'—')+'</span>';
  }
  if (['sale_price','list_price','today_sale_price','yesterday_sale_price'].includes(k))
    return v ? (+v).toLocaleString()+'원' : '—';
  if (['price_discount_rate','price_change_rate'].includes(k))
    return v ? Math.round(+v*100)+'%' : '—';
  if (['price_change','price_discount_amount'].includes(k)) {
    if (!v && v!==0) return '—';
    const n=+v; return (n>0?'+':'')+n.toLocaleString()+'원';
  }
  if (k==='rank_change') {
    if (v===null||v==='') return '—';
    const n=+v;
    const col=n>0?'style="color:#e74c3c;font-weight:700"':n<0?'style="color:#3498db;font-weight:700"':'';
    return '<span '+col+'>'+(n>0?'▲':n<0?'▼':'—')+' '+Math.abs(n)+'</span>';
  }
  if (k==='product_url') return v?'<a href="'+v+'" target="_blank" style="color:#40916c;">링크</a>':'—';
  if (k==='category') return CAT_LABELS[v]||v;
  return String(v);
}

function renderTable() {
  const rows = getFiltered();
  const cols = getCols();
  const countId = {snapshots:'snap-count',changes:'chg-count',otuk:'otuk-count'}[currentTab];
  document.getElementById(countId).textContent = rows.length.toLocaleString()+'행';

  if (rows.length === 0) {
    document.getElementById('table-area').innerHTML = '<p class="no-data">데이터가 없습니다.</p>';
    return;
  }
  const thead = '<thead><tr>'+cols.map(c=>'<th>'+c.l+'</th>').join('')+'</tr></thead>';
  const tbody = '<tbody>'+rows.map(r=>
    '<tr>'+cols.map(c=>'<td>'+fmtCell(c.k,r[c.k])+'</td>').join('')+'</tr>'
  ).join('')+'</tbody>';
  document.getElementById('table-area').innerHTML = '<table>'+thead+tbody+'</table>';
}

function toCSVStr(rows, cols) {
  const h = cols.map(c=>'"'+c.l+'"').join(',');
  const b = rows.map(r=>cols.map(c=>{
    const v=r[c.k]; if(v===null||v===undefined) return '';
    return '"'+String(v).replace(/"/g,'""')+'"';
  }).join(',')).join('\\n');
  return h+'\\n'+b;
}

function downloadCSV(tab) {
  const old = currentTab; currentTab = tab;
  const rows = getFiltered(); currentTab = old;
  const cols = tab==='changes' ? CHG_COLS : SNAP_COLS;
  const csv  = toCSVStr(rows, cols);
  const blob = new Blob([csv], {type:'text/csv;charset=utf-8;'});
  const url  = URL.createObjectURL(blob);
  const a    = Object.assign(document.createElement('a'),{href:url,download:'oliveyoung_'+tab+'_'+new Date().toISOString().slice(0,10)+'.csv'});
  a.click(); URL.revokeObjectURL(url);
}

function downloadExcel(tab) {
  const old = currentTab; currentTab = tab;
  const rows = getFiltered(); currentTab = old;
  const cols = tab==='changes' ? CHG_COLS : SNAP_COLS;
  const data = [cols.map(c=>c.l)].concat(rows.map(r=>cols.map(c=>{
    const v=r[c.k];
    if(v===null||v===undefined) return '';
    if(typeof v==='boolean') return v?'예':'아니오';
    return v;
  })));
  const ws = XLSX.utils.aoa_to_sheet(data);
  // 컬럼 너비 자동 설정
  ws['!cols'] = cols.map(c=>({wch: Math.max(c.l.length*2, 12)}));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, tab);
  XLSX.writeFile(wb, 'oliveyoung_'+tab+'_'+new Date().toISOString().slice(0,10)+'.xlsx');
}

renderTable();
<\/script>
</body>
</html>`;
}

module.exports = { generateReport };

if (require.main === module) {
  generateReport().catch(err => { console.error(err.message); process.exit(1); });
}

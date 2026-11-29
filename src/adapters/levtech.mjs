// レバテックアダプタ(PoC 03 / スパイク 06 流用)。
// persistent context + 実 Chrome。ライフサイクルは呼び出し側(ジョブ)が
// withLevtech() で管理し、エラー時も必ず context を閉じる。
import { chromium } from 'playwright';
import { PROFILE_DIR } from '../config.mjs';
import { sameTime, toMinutes } from '../plan.mjs';

export class SessionExpiredError extends Error {
  constructor() {
    super('レバテックのセッションが切れています。ログインし直してください');
    this.code = 'session-expired';
  }
}

export async function withLevtech(fn) {
  let context;
  try {
    context = await chromium.launchPersistentContext(PROFILE_DIR, {
      headless: false,
      channel: 'chrome',
      viewport: null,
    });
  } catch (err) {
    if (/ProcessSingleton|SingletonLock|browser is already in use/i.test(err.message)) {
      throw Object.assign(
        new Error('プロファイルが他の Chrome に使用中です。ログイン用に開いた Chrome を完全終了(Cmd+Q)してください'),
        { code: 'profile-locked' }
      );
    }
    throw err;
  }
  try {
    const page = context.pages()[0] ?? (await context.newPage());
    return await fn(page);
  } finally {
    await context.close().catch(() => {});
  }
}

// セッションのプリフライトチェック(全レバテックジョブの前段で必須)
export async function assertSession(page, config) {
  await page.goto(config.levtech.topUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(3000); // SPA の描画待ち
  if ((await page.getByText('Googleでログイン').count()) > 0) throw new SessionExpiredError();
}

// ---- 作業報告の URL / ステータス(2026-11 の DOM 刷新後) ----------------------
// 一覧のリンクは /p/work-report/{id}/(旧: /p/workreport/{id}/)。
// 入力欄は詳細ページに統合された(旧: /p/workreport/input/{id}/)。旧形式の手動 URL も受け付ける
const REPORT_ID_RE = /\/p\/work-?report\/(?:input\/)?(\d+)(?:\/|$|[?#])/;

export function reportIdFrom(url) {
  const m = REPORT_ID_RE.exec(String(url ?? ''));
  return m ? m[1] : null;
}

export function reportUrl(id) {
  return `https://platform.levtech.jp/p/work-report/${id}/`;
}

// 一覧のステータスバッジ <div data-status="needs-action" aria-label="ステータス: 要対応">。
// data-status → aria-label → 行テキストの順で判定する
const STATUS_BY_KEY = { 'needs-action': '要対応', completed: '完了' };
export function statusOf({ dataStatus, ariaLabel, rowText }) {
  if (dataStatus && STATUS_BY_KEY[dataStatus]) return STATUS_BY_KEY[dataStatus];
  const fromAria = /ステータス[:：]\s*(\S+)/.exec(ariaLabel ?? '');
  if (fromAria) return fromAria[1];
  const t = rowText ?? '';
  return /要対応/.test(t) ? '要対応' : /確認待ち/.test(t) ? '確認待ち' : /完了/.test(t) ? '完了' : '不明';
}

// 一覧から対象月の作業報告 id を解決する(§10-1 で確定した方式)
// 戻り値: { id, status, rowText }
export async function resolveReportId(page, config, month) {
  const [y, m] = month.split('-');
  const periodHead = `${y}/${m}/01`; // 行内の期間テキスト YYYY/MM/01~YYYY/MM/DD
  await page.goto(config.levtech.listUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2000);

  const rows = await page.evaluate(() => {
    const trim = (s) => (s || '').replace(/\s+/g, ' ').trim();
    return [...document.querySelectorAll('a')].map((a) => {
      // セル自体が <a class="...cellLink"> のため、実要素の <tr>/<li> から行全体を取る
      const row = a.closest('tr, li') ?? a.parentElement?.closest('[class*="item"], [class*="card"], [class*="row"]') ?? a;
      const badge = row.querySelector('[data-status]');
      return {
        href: a.getAttribute('href') || '',
        // セル間に区切りが無いと「要対応2026/11/01~…」と連結されるため、セル単位で空白を挟む
        rowText: trim([...row.querySelectorAll('td')].map((td) => td.textContent).join(' ') || row.textContent),
        dataStatus: badge?.getAttribute('data-status') ?? null,
        ariaLabel: badge?.getAttribute('aria-label') ?? null,
      };
    });
  });
  const hit = rows.find((r) => reportIdFrom(r.href) && r.rowText.includes(periodHead));
  if (!hit) {
    throw Object.assign(
      new Error(`一覧に ${y}年${Number(m)}月 の行が見つかりませんでした。URL の手動入力で続行できます`),
      { code: 'url-unresolved' }
    );
  }
  return { id: reportIdFrom(hit.href), status: statusOf(hit), rowText: hit.rowText };
}

// 月照合ガード(F1 手順3): 詳細ページの「報告月 YYYY年MM月」を読み取り、対象月と突合
export async function assertMonthMatches(page, id, month) {
  const [y, m] = month.split('-').map(Number);
  await page.goto(reportUrl(id), { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2000);
  const body = await page.evaluate(() => document.body.innerText);
  const found = /報告月[\s::]*([0-9]{4})\s*年\s*([0-9]{1,2})\s*月/.exec(body.replace(/\s+/g, ' '));
  if (!found) {
    throw new Error(`詳細ページから「報告月」を読み取れませんでした(id=${id})。画面構造が変わった可能性があります`);
  }
  const pageMonth = `${found[1]}年${Number(found[2])}月`;
  if (Number(found[1]) !== y || Number(found[2]) !== m) {
    throw new Error(`月照合ガード: ページの報告月(${pageMonth})が対象月(${y}年${m}月)と一致しません。中断します`);
  }
  return pageMonth;
}

// ---- 入力フォームのセレクタ(2026-11 の DOM 刷新後) ----------------------------
// クラス名(u3eC6a_ 等)はビルドごとに変わるハッシュ付きのため使わない。
// 入力欄は name="rows.{i}.{field}"(i は 0 始まりの日番号: 1日 → rows.0)、
// ボタンは data-click-label で特定する
const FIELDS = { start: 'startTime', end: 'endTime', rest: 'breakTime' };
const SAVE_BUTTON = 'button[data-click-label="作業報告_詳細_保存CTA"]';

// 'YYYY-MM-DD' → フォームの行番号(0 始まり)
export function rowIndexOf(date) {
  const d = Number(String(date).slice(8, 10));
  if (!Number.isInteger(d) || d < 1 || d > 31) throw new Error(`日付から行番号を求められません: ${date}`);
  return d - 1;
}

export function fieldSelector(date, key) {
  return `input[name="rows.${rowIndexOf(date)}.${FIELDS[key]}"]`;
}

// rows.{i} の行が本当に day.label の日か(行番号のズレ検出)。一致しなければ null
async function locateDayRow(page, day) {
  const startInput = page.locator(fieldSelector(day.date, 'start'));
  if ((await startInput.count()) !== 1) return null;
  const rowText = (await startInput.locator('xpath=ancestor::tr[1]').innerText()).trim();
  if (!rowText.startsWith(day.label)) return null; // 例: 「11/01（日）」
  return {
    start: startInput,
    end: page.locator(fieldSelector(day.date, 'end')),
    rest: page.locator(fieldSelector(day.date, 'rest')),
  };
}

// 入力ページの全行をスクレイプし、既存値を返す(読み取りのみ)
// 戻り値: Map<label, {start, end, rest}>
export async function scrapeRows(page, inputUrl, days) {
  if (page.url() !== inputUrl) {
    await page.goto(inputUrl, { waitUntil: 'domcontentloaded' });
  }
  // 保存ボタンは未変更時 disabled のため、可視ではなく存在(attached)で描画完了を判定する
  await page.waitForSelector(SAVE_BUTTON, { state: 'attached', timeout: 15000 });
  const existing = new Map();
  for (const day of days) {
    const row = await locateDayRow(page, day);
    if (!row) continue; // 行が無い/日付が合わない → absent 扱い(期待値があれば呼び出し側で中断)
    existing.set(day.label, {
      start: (await row.start.inputValue()).trim(),
      end: (await row.end.inputValue()).trim(),
      rest: (await row.rest.inputValue()).trim(),
    });
  }
  return existing;
}

// 入力欄のバリデーションエラー(data-error="true")を列挙する。保存前に空であることを確認する
export async function fieldErrors(page) {
  return await page.evaluate(() =>
    [...document.querySelectorAll('input[data-error="true"], input[aria-invalid="true"]')].map((el) => {
      const msg = el.closest('.volt-Tooltip')?.querySelector('.volt-TooltipContent')?.textContent?.trim() ?? '';
      return `${el.getAttribute('name')}${msg ? `: ${msg}` : ''}`;
    })
  );
}

// 期待値照合(F1 手順4): 各行のアクションを決定する
// action: 'match'(一致) | 'fill'(空欄→入力) | 'skip'(両方空欄) | 'mismatch'(要承認) | 'absent'(行なし)
export function classifyRows(days, existing) {
  return days.map((day) => {
    const ex = existing.get(day.label) ?? null;
    const expected = day.expected;
    let action;
    if (!ex) {
      action = 'absent';
    } else {
      const expectedEmpty = !expected.start && !expected.end && !expected.rest;
      const existingEmpty = !ex.start && !ex.end && !ex.rest;
      if (expectedEmpty && existingEmpty) action = 'skip';
      else if (existingEmpty) action = 'fill';
      else if (sameTime(ex.start, expected.start) && sameTime(ex.end, expected.end) && sameTime(ex.rest, expected.rest)) action = 'match';
      else action = 'mismatch';
    }
    return { ...day, existing: ex, action };
  });
}

// 期待値があるのに行が見つからない日(P2-2)。無警告でスキップすると、入力漏れがあるのに
// ジョブが成功として報告される。呼び出し側はこれが空でなければ中断する
export function absentExpectedRows(rows) {
  return rows.filter(
    (r) => r.action === 'absent' && (r.expected.start || r.expected.end || r.expected.rest)
  );
}

// 承認済みの計画をフォームへ反映する(fill + 承認された mismatch のみ)
export async function applyRows(page, rows, approvedDates) {
  const applied = [];
  for (const row of rows) {
    const write = row.action === 'fill' || (row.action === 'mismatch' && approvedDates.includes(row.date));
    if (!write) continue;
    const inputs = await locateDayRow(page, row);
    if (!inputs) throw new Error(`${row.label} の入力欄が見つかりません(画面構造の変化の可能性)。保存せず中断します`);
    await inputs.start.fill(row.expected.start);
    await inputs.end.fill(row.expected.end);
    await inputs.rest.fill(row.expected.rest);
    await inputs.rest.blur(); // 作業時間の自動計算を発火
    applied.push(row);
  }
  return applied;
}

// 保存前の最終突合(F1 手順6): 全行を再スクレイプし、最終期待状態と比較
export function finalExpectedState(rows, approvedDates) {
  return rows.map((row) => {
    const overwritten = row.action === 'fill' || (row.action === 'mismatch' && approvedDates.includes(row.date));
    const finalValues = overwritten ? row.expected : (row.existing ?? { start: '', end: '', rest: '' });
    return { ...row, finalValues };
  });
}

export function verifyAgainst(finalRows, rescraped) {
  const diffs = [];
  for (const row of finalRows) {
    if (row.action === 'absent') continue;
    const now = rescraped.get(row.label);
    if (!now) {
      diffs.push(`${row.label}: 再取得で行が見つかりません`);
      continue;
    }
    const f = row.finalValues;
    if (!sameTime(now.start, f.start) || !sameTime(now.end, f.end) || !sameTime(now.rest, f.rest)) {
      diffs.push(`${row.label}: 期待 ${f.start || '空'}-${f.end || '空'}/${f.rest || '空'} 実際 ${now.start || '空'}-${now.end || '空'}/${now.rest || '空'}`);
    }
  }
  return diffs;
}

// 保存(F1 手順7): 「保存する」→ 「更新しました。」のアサート
// 隣の「報告する」(data-click-label="作業報告_詳細_報告CTA")は不可逆のため絶対に押さない。
// 保存ボタンは変更があるまで disabled。click() は enabled になるまで待つ
export async function saveAndAssert(page) {
  const errors = await fieldErrors(page);
  if (errors.length > 0) throw new Error(`入力エラーがあるため保存しません: ${errors.join(' / ')}`);
  await page.locator(SAVE_BUTTON).click({ timeout: 10000 });
  await page.waitForSelector('text=更新しました', { timeout: 20000 });
}

// サマリ用: 入力日数と合計時間(分)
export function summarize(finalRows) {
  let days = 0;
  let minutes = 0;
  for (const row of finalRows) {
    const f = row.finalValues;
    if (f && f.start && f.end) {
      days++;
      minutes += toMinutes(f.end) - toMinutes(f.start) - (toMinutes(f.rest) ?? 0);
    }
  }
  return { days, minutes, hours: `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}` };
}

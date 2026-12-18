// Payment cards used to pay for tracked upstream subscriptions.

import { randomBytes } from "node:crypto";
import { type AdminPaymentCard, PAYMENT_CARD_BRANDS, type PaymentCardBrand } from "../shared/api.ts";
import type { Db } from "./db.ts";
import { slugify } from "./format.ts";
import { UsageError } from "./keys.ts";

const LAST4_RE = /^\d{4}$/;
const MAX_LABEL_LEN = 64;
const BRAND_SET = new Set<string>(PAYMENT_CARD_BRANDS);

function parseCardRow(row: Record<string, unknown>): AdminPaymentCard {
  return {
    id: String(row.id),
    brand: String(row.brand) as PaymentCardBrand,
    last4: row.last4 === null || row.last4 === undefined ? null : String(row.last4),
    label: row.label === null || row.label === undefined ? null : String(row.label),
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  };
}

export function normalizePaymentCardBrand(raw: unknown): PaymentCardBrand {
  if (typeof raw !== "string") {
    throw new UsageError(`brand must be one of: ${PAYMENT_CARD_BRANDS.join(", ")}`);
  }
  const clean = raw.trim().toLowerCase();
  if (!BRAND_SET.has(clean)) {
    throw new UsageError(`brand must be one of: ${PAYMENT_CARD_BRANDS.join(", ")}`);
  }
  return clean as PaymentCardBrand;
}

export function normalizePaymentCardLast4(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "string") throw new UsageError("last4 must be a 4-digit string");
  const clean = raw.trim();
  if (!clean) return null;
  if (!LAST4_RE.test(clean)) throw new UsageError("last4 must be exactly 4 digits");
  return clean;
}

export function normalizePaymentCardLabel(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "string") throw new UsageError("label must be a string");
  const clean = raw.trim();
  if (!clean) return null;
  if (clean.length > MAX_LABEL_LEN) throw new UsageError(`label must be at most ${MAX_LABEL_LEN} characters`);
  return clean;
}

async function generateCardId(
  tx: Db,
  brand: PaymentCardBrand,
  last4: string | null,
  label: string | null,
): Promise<string> {
  const parts: string[] = [brand];
  if (last4) parts.push(last4);
  const labelSlug = label ? slugify(label) : "";
  if (labelSlug && labelSlug !== brand) parts.push(labelSlug);
  const base = parts.join("-").slice(0, 48);

  const existing = new Set(
    (await tx<{ id: string }[]>`select id from payment_cards where id = ${base} or id like ${`${base}-%`}`).map((r) =>
      String(r.id),
    ),
  );
  if (!existing.has(base)) return base;
  for (let n = 2; n < 1000; n++) {
    const candidate = `${base}-${n}`;
    if (!existing.has(candidate)) return candidate;
  }
  return `${brand}-${randomBytes(4).toString("hex")}`;
}

export async function listPaymentCards(sql: Db): Promise<AdminPaymentCard[]> {
  const rows = await sql<Record<string, unknown>[]>`
    select id, brand, last4, label, created_at
    from payment_cards
    order by created_at asc, id asc`;
  return rows.map(parseCardRow);
}

export async function createPaymentCard(
  sql: Db,
  input: { brand: unknown; last4?: unknown; label?: unknown },
): Promise<AdminPaymentCard> {
  const brand = normalizePaymentCardBrand(input.brand);
  const last4 = normalizePaymentCardLast4(input.last4);
  const label = normalizePaymentCardLabel(input.label);

  return await sql.begin(async (tx) => {
    const id = await generateCardId(tx, brand, last4, label);
    const [row] = await tx<Record<string, unknown>[]>`
      insert into payment_cards (id, brand, last4, label)
      values (${id}, ${brand}, ${last4}, ${label})
      returning id, brand, last4, label, created_at`;
    return parseCardRow(row!);
  });
}

export async function updatePaymentCard(
  sql: Db,
  id: string,
  patch: { brand?: unknown; last4?: unknown; label?: unknown },
): Promise<AdminPaymentCard> {
  const cleanId = id.trim();
  if (!cleanId) throw new UsageError("payment card id is required");

  const existingRows = await sql<Record<string, unknown>[]>`
    select id, brand, last4, label, created_at
    from payment_cards
    where id = ${cleanId}
    limit 1`;
  if (!existingRows[0]) throw new UsageError(`no such payment card: "${cleanId}"`);
  const existing = parseCardRow(existingRows[0]);

  const brand = "brand" in patch && patch.brand !== undefined ? normalizePaymentCardBrand(patch.brand) : existing.brand;
  const last4 = "last4" in patch ? normalizePaymentCardLast4(patch.last4) : existing.last4;
  const label = "label" in patch ? normalizePaymentCardLabel(patch.label) : existing.label;

  const [row] = await sql<Record<string, unknown>[]>`
    update payment_cards
    set brand = ${brand}, last4 = ${last4}, label = ${label}
    where id = ${cleanId}
    returning id, brand, last4, label, created_at`;
  return parseCardRow(row!);
}

export async function deletePaymentCard(sql: Db, id: string): Promise<AdminPaymentCard> {
  const cleanId = id.trim();
  if (!cleanId) throw new UsageError("payment card id is required");
  const rows = await sql<Record<string, unknown>[]>`
    delete from payment_cards
    where id = ${cleanId}
    returning id, brand, last4, label, created_at`;
  if (!rows[0]) throw new UsageError(`no such payment card: "${cleanId}"`);
  return parseCardRow(rows[0]);
}

async function ensureCardExists(tx: Db, cardId: string): Promise<void> {
  const rows = await tx<{ id: string }[]>`select id from payment_cards where id = ${cardId} limit 1`;
  if (!rows[0]) throw new UsageError(`no such payment card: "${cardId}"`);
}

async function applyAccountPaymentCard(tx: Db, provider: string, source: string, cardId: string | null): Promise<void> {
  // Leave `updated_at` untouched on existing rows so assigning a payment card
  // does not override an upgrade-inferred billing day (`resolveEffectiveBillingDay`).
  const updated = await tx<{ source: string }[]>`
    update subscriptions
    set payment_card_id = ${cardId}
    where provider = ${provider} and source = ${source}
    returning source`;
  if (updated.length > 0 || cardId === null) return;
  await tx`
    insert into subscriptions (provider, source, payment_card_id, updated_at)
    values (${provider}, ${source}, ${cardId}, now())
    on conflict (provider, source) do update set payment_card_id = excluded.payment_card_id`;
}

export async function setSubscriptionPaymentCard(
  sql: Db,
  provider: string,
  source: string,
  paymentCardId: string | null,
): Promise<void> {
  const p = provider.trim().toLowerCase();
  const s = source.trim();
  if (!p || !s) throw new UsageError("provider and source are required");
  const cardId = paymentCardId === null ? null : paymentCardId.trim() || null;

  await sql.begin(async (tx) => {
    if (cardId !== null) await ensureCardExists(tx, cardId);
    await applyAccountPaymentCard(tx, p, s, cardId);
  });
}

export async function assignPaymentCardAccounts(
  sql: Db,
  cardId: string,
  accounts: ReadonlyArray<{ provider: string; source: string }>,
): Promise<{ assigned: number; unassigned: number }> {
  const cleanId = cardId.trim();
  if (!cleanId) throw new UsageError("payment card id is required");

  const targetMap = new Map<string, { provider: string; source: string }>();
  for (const acc of accounts) {
    const p = typeof acc.provider === "string" ? acc.provider.trim().toLowerCase() : "";
    const s = typeof acc.source === "string" ? acc.source.trim() : "";
    if (!p || !s) throw new UsageError("each account must have provider and source");
    targetMap.set(`${p}\0${s}`, { provider: p, source: s });
  }

  return await sql.begin(async (tx) => {
    await ensureCardExists(tx, cleanId);

    const currentRows = await tx<{ provider: string; source: string }[]>`
      select provider, source
      from subscriptions
      where payment_card_id = ${cleanId}`;

    let unassigned = 0;
    for (const row of currentRows) {
      const p = String(row.provider).toLowerCase();
      const s = String(row.source);
      if (!targetMap.has(`${p}\0${s}`)) {
        await tx`
          update subscriptions
          set payment_card_id = null
          where provider = ${p} and source = ${s} and payment_card_id = ${cleanId}`;
        unassigned += 1;
      }
    }

    for (const { provider, source } of targetMap.values()) {
      await applyAccountPaymentCard(tx, provider, source, cleanId);
    }

    return { assigned: targetMap.size, unassigned };
  });
}

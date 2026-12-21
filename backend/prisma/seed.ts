// Prim'O seed: a believable demo world plus the fixtures the integration tests rely on.
//
//   1. Le Comptoir des Halles - brasserie, 2 managers, 10 employees, six months of history:
//      purchases, envelopes in every mode, distributions, redemptions, a manager who left.
//      This is the showcase: every dashboard (owner stats, manager envelopes, employee wallet,
//      admin ledger) has something to show.
//   2. Hôtel Rivage - small company on the direct owner -> employee flow (no managers).
//   3. Boulangerie Saint-Clair (PENDING) and Horizon Conseil (REJECTED) - admin validation queue.
//   4. Acme / TestCo - test fixtures. tests/integration depends on these exact accounts
//      (boss@acme.fr, manager@acme.fr, jean.dupont@acme.fr with 30 tokens, TestCo, Netflix).
//
// Every balance moves through the same rules as the services: the pool is only funded by a
// purchase row, every credit/debit is written in the same transaction as its ledger row, and
// manager retribution comes from the real computeRetribution(). The seed ends by recomputing
// every balance from the ledger and fails loudly if one does not match.
//
// Showcase emails use the reserved .test TLD (RFC 2606): a password-reset mail sent from the
// public demo can never reach a real inbox.

import crypto from 'crypto'
import { PrismaClient, type Prisma, type RetributionMode, type Role } from '@prisma/client'
import bcrypt from 'bcrypt'
import { computeRetribution } from '../src/lib/retribution'

const prisma = new PrismaClient()

const DEMO_PASSWORD = 'password123'
// Bcrypt cost per CLAUDE.md (>= 12). Hashed once and shared: every demo account has the same
// password, and 30 hashes at cost 12 would add ~10 s to every seed.
const PASSWORD_HASH = bcrypt.hash(DEMO_PASSWORD, 12)

const CODES_PER_OFFER = 25

// ─── Deterministic randomness ────────────────────────────────────────────────────────────────
// A seeded PRNG (mulberry32) instead of Math.random(): every run produces the same amounts,
// recipients and spread, so screenshots stay stable. Dates are relative to "now" so the
// dashboard always shows the last six months, whenever the seed runs.

function mulberry32(seed: number): () => number {
  let a = seed
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const rand = mulberry32(20261221)
const int = (min: number, max: number): number => min + Math.floor(rand() * (max - min + 1))

function pick<T>(items: readonly T[]): T {
  const item = items[Math.floor(rand() * items.length)]
  if (item === undefined) throw new Error('pick() on an empty list')
  return item
}

// n distinct items, in random order (partial Fisher-Yates).
function sample<T>(items: readonly T[], n: number): T[] {
  const copy = [...items]
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1))
    ;[copy[i], copy[j]] = [copy[j] as T, copy[i] as T]
  }
  return copy.slice(0, n)
}

const NOW = Date.now()
const DAY = 86_400_000

// daysAgo(12, 14) = twelve days ago, at 14:xx. Never call it with 0: "today at 18h" can be
// in the future.
function daysAgo(days: number, hour = 10): Date {
  const d = new Date(NOW - days * DAY)
  d.setHours(hour, int(0, 59), 0, 0)
  return d
}

// inMonth(2, 14, 17) = the 14th of the month two months ago, at 17:xx. Calendar months, not
// 30-day blocks: the owner's evolution chart groups by date_trunc('month'), so the current month
// needs its share of activity. Clamped to two days ago so nothing lands in the future.
function inMonth(monthsBack: number, day: number, hour: number): Date {
  const now = new Date(NOW)
  const d = new Date(now.getFullYear(), now.getMonth() - monthsBack, day, hour, int(0, 59))
  return new Date(Math.min(d.getTime(), NOW - 2 * DAY))
}

// Splits `total` into integers proportional to `weights` (largest remainder method). The parts
// always add up to exactly `total`: distributeEnvelope rejects any other sum.
function split(total: number, weights: readonly number[]): number[] {
  const sum = weights.reduce((s, w) => s + w, 0)
  const raw = weights.map((w) => (total * w) / sum)
  const parts = raw.map(Math.floor)
  let rest = total - parts.reduce((s, p) => s + p, 0)
  const byRemainder = raw
    .map((r, i) => ({ i, remainder: r - Math.floor(r) }))
    .sort((a, b) => b.remainder - a.remainder)
  for (const { i } of byRemainder) {
    if (rest <= 0) break
    parts[i] = (parts[i] ?? 0) + 1
    rest--
  }
  return parts
}

// Invite codes come from crypto, not the PRNG: the demo is public and the seed is in the repo,
// so a deterministic code would let anyone join the showcase company. Same alphabet and length
// as invite.service.
function inviteCode(): string {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
  return Array.from(crypto.randomBytes(12), (b) => alphabet[b % alphabet.length]).join('')
}

// ─── Users ───────────────────────────────────────────────────────────────────────────────────

interface NewUser {
  email: string
  role: Role | null
  firstName?: string
  lastName?: string
  companyId?: string
  avatar?: string
  createdAt?: Date
  lastLoginAt?: Date
}

async function createUser(u: NewUser): Promise<string> {
  const user = await prisma.user.create({
    data: {
      email: u.email,
      passwordHash: await PASSWORD_HASH,
      role: u.role,
      firstName: u.firstName ?? null,
      lastName: u.lastName ?? null,
      companyId: u.companyId ?? null,
      profilePhoto: u.avatar ?? null,
      isEmailVerified: true,
      lastLoginAt: u.lastLoginAt ?? null,
      ...(u.createdAt ? { createdAt: u.createdAt } : {}),
    },
    select: { id: true },
  })
  return user.id
}

// ─── Ledger operations ───────────────────────────────────────────────────────────────────────
// Each one mirrors a service (stripeWebhook, attribution, redemption, admin) with the same
// guards and the same "balance + ledger row in one transaction" rule. The only difference is
// the explicit date, so the history can be spread over past months.

async function debitPool(tx: Prisma.TransactionClient, companyId: string, amount: number): Promise<void> {
  const debit = await tx.company.updateMany({
    where: { id: companyId, tokenBalance: { gte: amount } },
    data: { tokenBalance: { decrement: amount } },
  })
  if (debit.count === 0) throw new Error(`Seed: pool insuffisant pour débiter ${amount} jetons`)
}

let stripeSessions = 0

async function buyTokens(p: {
  companyId: string
  byId: string
  amount: number
  at: Date
  viaStripe: boolean
}): Promise<void> {
  await prisma.$transaction([
    prisma.companyTokenPurchase.create({
      data: {
        amount: p.amount,
        note: p.viaStripe ? 'Recharge Stripe' : 'Crédit de bienvenue',
        companyId: p.companyId,
        createdById: p.byId,
        createdAt: p.at,
        stripeSessionId: p.viaStripe ? `cs_demo_${String(++stripeSessions).padStart(4, '0')}` : null,
      },
    }),
    prisma.company.update({
      where: { id: p.companyId },
      data: { tokenBalance: { increment: p.amount } },
    }),
  ])
}

// Owner -> manager envelope (allocateToManager): debits the pool, creates an A_DISTRIBUER row.
async function allocate(p: {
  companyId: string
  ownerId: string
  managerId: string
  amount: number
  mode: RetributionMode
  percentage?: number
  at: Date
}): Promise<string> {
  return prisma.$transaction(async (tx) => {
    await debitPool(tx, p.companyId, p.amount)
    const allocation = await tx.allocation.create({
      data: {
        amount: p.amount,
        mode: p.mode,
        percentage: p.percentage ?? null,
        status: 'A_DISTRIBUER',
        companyId: p.companyId,
        managerId: p.managerId,
        createdById: p.ownerId,
        createdAt: p.at,
      },
      select: { id: true },
    })
    return allocation.id
  })
}

interface Recipient {
  employeeId: string
  motifId: string
  weight: number
}

// Manager distributes an envelope (distributeEnvelope): R goes to the manager, the rest is split
// between the recipients, the envelope is frozen as DISTRIBUEE.
async function distribute(allocationId: string, recipients: readonly Recipient[], at: Date): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const alloc = await tx.allocation.findUniqueOrThrow({
      where: { id: allocationId },
      select: { amount: true, mode: true, percentage: true, managerId: true, companyId: true },
    })
    // Same team size rule as the service (active employees), evaluated at distribution time.
    const teamSize = await tx.user.count({
      where: { companyId: alloc.companyId, role: 'EMPLOYEE', deletedAt: null, createdAt: { lte: at } },
    })
    const retribution = computeRetribution({ ...alloc, teamSize })
    const amounts = split(alloc.amount - retribution, recipients.map((r) => r.weight))

    await tx.allocation.update({
      where: { id: allocationId },
      data: { status: 'DISTRIBUEE', retributionAmount: retribution, distributedAt: at },
    })
    if (retribution > 0) {
      await tx.user.update({ where: { id: alloc.managerId }, data: { balance: { increment: retribution } } })
    }
    for (const [i, r] of recipients.entries()) {
      const amount = amounts[i] ?? 0
      if (amount === 0) continue // CHECK amount > 0; the sum is unchanged.
      await tx.user.update({ where: { id: r.employeeId }, data: { balance: { increment: amount } } })
      await tx.attribution.create({
        data: {
          amount,
          motifId: r.motifId,
          companyId: alloc.companyId,
          managerId: alloc.managerId,
          employeeId: r.employeeId,
          allocationId,
          createdAt: at,
        },
      })
    }
  })
}

// Owner -> employee, no envelope (createAttribution): small-company flow.
async function giveDirect(p: {
  companyId: string
  ownerId: string
  employeeId: string
  amount: number
  motifId: string
  at: Date
}): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await debitPool(tx, p.companyId, p.amount)
    await tx.user.update({ where: { id: p.employeeId }, data: { balance: { increment: p.amount } } })
    await tx.attribution.create({
      data: {
        amount: p.amount,
        motifId: p.motifId,
        companyId: p.companyId,
        managerId: p.ownerId,
        employeeId: p.employeeId,
        createdAt: p.at,
      },
    })
  })
}

// A manager leaves (softDeleteUser + refundPendingEnvelopes): undistributed envelopes go back
// to the pool as ANNULEE, the personal balance dies with the account.
async function removeManager(managerId: string, at: Date): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const pending = await tx.allocation.findMany({
      where: { managerId, status: 'A_DISTRIBUER' },
      select: { id: true, amount: true, companyId: true },
    })
    for (const envelope of pending) {
      await tx.allocation.update({ where: { id: envelope.id }, data: { status: 'ANNULEE' } })
      await tx.company.update({
        where: { id: envelope.companyId },
        data: { tokenBalance: { increment: envelope.amount } },
      })
    }
    await tx.user.update({ where: { id: managerId }, data: { balance: 0, deletedAt: at } })
  })
}

interface Offer {
  id: string
  cost: number
}

// Employee buys an offer (redeemOffer): claims a free promo code, debits the wallet.
async function redeem(p: {
  employeeId: string
  companyId: string
  offer: Offer
  at: Date
  used: boolean
}): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const code = await tx.promoCode.findFirst({
      where: { offerId: p.offer.id, isUsed: false },
      orderBy: { code: 'asc' },
      select: { id: true },
    })
    if (!code) throw new Error('Seed: offre en rupture de codes promo')
    await tx.promoCode.update({ where: { id: code.id }, data: { isUsed: true, usedAt: p.at } })

    const debit = await tx.user.updateMany({
      where: { id: p.employeeId, balance: { gte: p.offer.cost } },
      data: { balance: { decrement: p.offer.cost } },
    })
    if (debit.count === 0) throw new Error('Seed: solde employé insuffisant')

    await tx.redemption.create({
      data: {
        amount: p.offer.cost,
        employeeId: p.employeeId,
        offerId: p.offer.id,
        promoCodeId: code.id,
        companyId: p.companyId,
        used: p.used,
        createdAt: p.at,
      },
    })
  })
}

// One redemption per date, by an employee who can afford an offer. Employees keep part of their
// balance: it is a wallet, not a pass-through.
async function shoppingSpree(p: {
  companyId: string
  employeeIds: readonly string[]
  offers: readonly Offer[]
  dates: readonly Date[]
}): Promise<void> {
  const cheapest = Math.min(...p.offers.map((o) => o.cost))
  const chronological = [...p.dates].sort((a, b) => a.getTime() - b.getTime())

  for (const at of chronological) {
    const wallets = await prisma.user.findMany({
      where: { id: { in: [...p.employeeIds] }, createdAt: { lte: at }, balance: { gte: cheapest * 2 } },
      select: { id: true, balance: true },
      orderBy: { email: 'asc' }, // Stable order, or pick() would not be reproducible.
    })
    if (wallets.length === 0) continue
    const buyer = pick(wallets)
    const offer = pick(p.offers.filter((o) => o.cost <= buyer.balance))
    // Older codes have usually been used at the merchant already; recent ones not yet.
    const used = NOW - at.getTime() > 7 * DAY && rand() < 0.85
    await redeem({ employeeId: buyer.id, companyId: p.companyId, offer, at, used })
  }
}

// ─── Reference data ──────────────────────────────────────────────────────────────────────────

const CATEGORIES = [
  { slug: 'food',     label: 'Restauration', icon: 'coffee', color: '#e5784a', sortOrder: 0 },
  { slug: 'shopping', label: 'Shopping',     icon: 'gift',   color: '#7c5cbf', sortOrder: 1 },
  { slug: 'culture',  label: 'Culture',      icon: 'ticket', color: '#2376ae', sortOrder: 2 },
  { slug: 'travel',   label: 'Voyage',       icon: 'plane',  color: '#1a9c5b', sortOrder: 3 },
  { slug: 'wellness', label: 'Bien-être',    icon: 'heart',  color: '#d64f6e', sortOrder: 4 },
  { slug: 'other',    label: 'Autre',        icon: 'gift',   color: '#00a19a', sortOrder: 5 },
]

// Official v1.1 motifs (§3.5): 13 motifs across 4 categories. The list is frozen and
// ADMIN-managed (employer-defined motifs come in V2).
const MOTIFS = [
  { tag: 'PONCTUALITE_PRESENCE', label: 'Ponctualité & présence', category: 'COMPORTEMENTS_INDIVIDUELS', compliment: "Toujours là, toujours à l'heure", sortOrder: 1 },
  { tag: 'PRISE_INITIATIVE', label: "Prise d'initiative", category: 'COMPORTEMENTS_INDIVIDUELS', compliment: "Tu n'as pas attendu qu'on te le demande", sortOrder: 2 },
  { tag: 'QUALITE_EXECUTION', label: "Qualité d'exécution", category: 'COMPORTEMENTS_INDIVIDUELS', compliment: "C'est fait, et c'est bien fait", sortOrder: 3 },
  { tag: 'AUTONOMIE', label: 'Autonomie', category: 'COMPORTEMENTS_INDIVIDUELS', compliment: 'Tu gères, et ça se voit', sortOrder: 4 },
  { tag: 'ATTITUDE_ACCUEIL_CLIENT', label: 'Attitude & accueil client', category: 'RELATION_CLIENT', compliment: "Tu as mis le client à l'aise dès le premier regard", sortOrder: 5 },
  { tag: 'GESTION_SITUATION_DIFFICILE', label: 'Gestion situation difficile', category: 'RELATION_CLIENT', compliment: 'Tu as géré avec calme et professionnalisme', sortOrder: 6 },
  { tag: 'FIDELISATION_CLIENT', label: 'Fidélisation client', category: 'RELATION_CLIENT', compliment: 'Ce client reviendra grâce à toi', sortOrder: 7 },
  { tag: 'VENTE_ADDITIONNELLE', label: 'Vente additionnelle', category: 'RELATION_CLIENT', compliment: 'Tu as su proposer au bon moment', sortOrder: 8 },
  { tag: 'ENTRAIDE_COOPERATION', label: 'Entraide & coopération', category: 'ESPRIT_COLLECTIF', compliment: "Tu as tiré l'équipe vers le haut", sortOrder: 9 },
  { tag: 'TRANSMISSION_COMPETENCES', label: 'Transmission de compétences', category: 'ESPRIT_COLLECTIF', compliment: "Tu as pris le temps d'expliquer - c'est rare", sortOrder: 10 },
  { tag: 'POLYVALENCE_ACCEPTEE', label: 'Polyvalence acceptée', category: 'ESPRIT_COLLECTIF', compliment: 'Tu as dit oui quand on avait besoin', sortOrder: 11 },
  { tag: 'PRESENCE_SITUATION_TENDUE', label: 'Présence en situation tendue', category: 'ENGAGEMENT', compliment: "Tu étais là quand c'était difficile", sortOrder: 12 },
  { tag: 'RESPECT_PROCESS_HYGIENE', label: 'Respect des process & hygiène', category: 'ENGAGEMENT', compliment: 'Rien ne traîne, tout est carré', sortOrder: 13 },
] as const

type MotifTag = (typeof MOTIFS)[number]['tag']

// Royalty-free thematic photos (Unsplash, no-attribution license), cropped square to fit the
// catalogue card frame.
const unsplash = (id: string): string => `https://images.unsplash.com/photo-${id}?w=800&h=800&fit=crop&q=80`

const OFFERS = [
  { partnerName: 'Amazon',       prefix: 'AMZ', cost: 20, discountPercent: 50, category: 'shopping', image: '1556742049-0cfed4f6a45d', isActive: true },
  { partnerName: 'Netflix',      prefix: 'NFX', cost: 15, discountPercent: 30, category: 'culture',  image: '1574375927938-d5a98e8ffe85', isActive: true },
  { partnerName: 'Uber Eats',    prefix: 'UBE', cost: 12, discountPercent: 25, category: 'food',     image: '1568901346375-23c9450c58cd', isActive: true },
  { partnerName: 'Spotify',      prefix: 'SPT', cost: 10, discountPercent: 40, category: 'culture',  image: '1511671782779-c97d3d27a1d4', isActive: true },
  { partnerName: 'Decathlon',    prefix: 'DEC', cost: 18, discountPercent: 20, category: 'wellness', image: '1538805060514-97d9cc17730c', isActive: true },
  { partnerName: 'SNCF Connect', prefix: 'SNC', cost: 25, discountPercent: 15, category: 'travel',   image: '1474487548417-781cb71495f3', isActive: true },
  // Inactive on purpose: shows the admin's on/off toggle, and stays out of the public catalogue.
  // No photo: the card falls back to the category thumbnail.
  { partnerName: 'Deliveroo',    prefix: 'DLV', cost: 12, discountPercent: 20, category: 'food',     image: null, isActive: false },
] as const

// Promo codes are deterministic (PRNG): they are only revealed after a purchase, so unlike
// invite codes they grant nothing to someone who reads the repo.
function promoCode(prefix: string): string {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
  const chunk = (): string => Array.from({ length: 4 }, () => pick([...alphabet])).join('')
  return `${prefix}-${chunk()}-${chunk()}`
}

// ─── Showcase: Le Comptoir des Halles ────────────────────────────────────────────────────────

const COMPTOIR = '@comptoir-halles.test'

type Side = 'salle' | 'cuisine'

// `hired` = days since they joined. `favor` skews Thomas's split toward Léa and Hugo, which is
// what the "équité par manager" stat is there to catch.
const COMPTOIR_STAFF: ReadonlyArray<{
  first: string
  last: string
  login: string
  side: Side
  hired: number
  favor: number
  avatar?: string
}> = [
  { first: 'Léa',    last: 'Fontaine', login: 'lea.fontaine',   side: 'salle',   hired: 210, favor: 3 },
  { first: 'Hugo',   last: 'Marchand', login: 'hugo.marchand',  side: 'salle',   hired: 210, favor: 3, avatar: 'av_3' },
  { first: 'Sofia',  last: 'Haddad',   login: 'sofia.haddad',   side: 'salle',   hired: 200, favor: 1, avatar: 'av_2' },
  { first: 'Nathan', last: 'Lefèvre',  login: 'nathan.lefevre', side: 'salle',   hired: 190, favor: 1 },
  { first: 'Chloé',  last: 'Petit',    login: 'chloe.petit',    side: 'salle',   hired: 120, favor: 1 },
  { first: 'Mai',    last: 'Nguyen',   login: 'mai.nguyen',     side: 'cuisine', hired: 215, favor: 1, avatar: 'av_6' },
  { first: 'Yanis',  last: 'Belkacem', login: 'yanis.belkacem', side: 'cuisine', hired: 210, favor: 1 },
  { first: 'Manon',  last: 'Garnier',  login: 'manon.garnier',  side: 'cuisine', hired: 205, favor: 1 },
  { first: 'Aïcha',  last: 'Diallo',   login: 'aicha.diallo',   side: 'cuisine', hired: 180, favor: 1, avatar: 'av_5' },
  { first: 'Théo',   last: 'Perrin',   login: 'theo.perrin',    side: 'cuisine', hired: 55,  favor: 1 },
]

// Each manager rewards from their own habits. Thomas never uses ESPRIT_COLLECTIF and nobody uses
// POLYVALENCE_ACCEPTEE: both show up as blind spots on the owner's dashboard.
const MOTIF_HABITS: Record<'thomas' | 'ines' | 'owner', readonly MotifTag[]> = {
  thomas: ['ATTITUDE_ACCUEIL_CLIENT', 'GESTION_SITUATION_DIFFICILE', 'FIDELISATION_CLIENT', 'VENTE_ADDITIONNELLE', 'PONCTUALITE_PRESENCE', 'PRESENCE_SITUATION_TENDUE'],
  ines: ['QUALITE_EXECUTION', 'RESPECT_PROCESS_HYGIENE', 'ENTRAIDE_COOPERATION', 'TRANSMISSION_COMPETENCES', 'AUTONOMIE', 'PRESENCE_SITUATION_TENDUE', 'PRISE_INITIATIVE'],
  owner: ['PRISE_INITIATIVE', 'QUALITE_EXECUTION', 'FIDELISATION_CLIENT', 'ENTRAIDE_COOPERATION'],
}

async function seedComptoir(adminId: string, motifId: (tag: MotifTag) => string, offers: readonly Offer[]) {
  const company = await prisma.company.create({
    data: { name: 'Le Comptoir des Halles', status: 'APPROVED', createdAt: daysAgo(220) },
  })
  const companyId = company.id

  const ownerId = await createUser({
    email: `camille.roche${COMPTOIR}`, role: 'OWNER', firstName: 'Camille', lastName: 'Roche',
    companyId, createdAt: daysAgo(220), lastLoginAt: daysAgo(2, 9),
  })
  const thomasId = await createUser({
    email: `thomas.girard${COMPTOIR}`, role: 'MANAGER', firstName: 'Thomas', lastName: 'Girard',
    companyId, avatar: 'av_1', createdAt: daysAgo(218), lastLoginAt: daysAgo(3, 18),
  })
  const inesId = await createUser({
    email: `ines.benali${COMPTOIR}`, role: 'MANAGER', firstName: 'Inès', lastName: 'Benali',
    companyId, createdAt: daysAgo(218), lastLoginAt: daysAgo(4, 15),
  })
  // Left the company three months ago: one distributed envelope, one cancelled and refunded.
  const julienId = await createUser({
    email: `julien.carre${COMPTOIR}`, role: 'MANAGER', firstName: 'Julien', lastName: 'Carré',
    companyId, createdAt: daysAgo(215), lastLoginAt: daysAgo(120),
  })

  const staff: Array<{ id: string; side: Side; hired: number; favor: number }> = []
  for (const s of COMPTOIR_STAFF) {
    const id = await createUser({
      email: `${s.login}${COMPTOIR}`, role: 'EMPLOYEE', firstName: s.first, lastName: s.last,
      companyId, createdAt: daysAgo(s.hired), lastLoginAt: daysAgo(int(2, 12), int(9, 22)),
      ...(s.avatar ? { avatar: s.avatar } : {}),
    })
    staff.push({ id, side: s.side, hired: s.hired, favor: s.favor })
  }
  const presentOn = (at: Date) => staff.filter((s) => NOW - s.hired * DAY < at.getTime())

  // Recipients for one envelope: 3-5 people present that day, mostly from the manager's side.
  const recipients = (side: Side, habits: readonly MotifTag[], at: Date, biased: boolean): Recipient[] => {
    const present = presentOn(at)
    const mine = present.filter((s) => s.side === side)
    const others = present.filter((s) => s.side !== side)
    const chosen = [...sample(mine, int(3, Math.min(4, mine.length))), ...sample(others, int(0, 1))]
    return chosen.map((s) => ({
      employeeId: s.id,
      motifId: motifId(pick(habits)),
      weight: (biased ? s.favor : 1) * (0.8 + rand() * 0.6),
    }))
  }

  // Six months, oldest first. In each month: top-up, envelopes, distributions a few days later,
  // a couple of direct thank-yous from the owner, then employees spend part of their wallet.
  const thomasEnvelopes = [100, 120, 90, 110, 120, 100]
  const inesEnvelopes = [90, 100, 100, 120, 110, 100]
  const topUps: Record<number, { amount: number; viaStripe: boolean }> = {
    5: { amount: 800, viaStripe: false }, // Welcome credit, granted by the admin.
    3: { amount: 600, viaStripe: true },
    1: { amount: 600, viaStripe: true },
  }

  for (let month = 5; month >= 0; month--) {
    const topUp = topUps[month]
    if (topUp) {
      await buyTokens({
        companyId, byId: topUp.viaStripe ? ownerId : adminId,
        amount: topUp.amount, viaStripe: topUp.viaStripe, at: inMonth(month, 1, 9),
      })
    }

    const allocatedAt = inMonth(month, 2, 10)

    // Thomas: 10 % retribution. This month's envelope is left A_DISTRIBUER, so logging in as him
    // lands on an envelope waiting to be shared.
    const thomasAlloc = await allocate({
      companyId, ownerId, managerId: thomasId, amount: thomasEnvelopes[5 - month] ?? 100,
      mode: 'POURCENTAGE', percentage: 10, at: allocatedAt,
    })
    if (month > 0) {
      const at = inMonth(month, int(4, 7), 22)
      await distribute(thomasAlloc, recipients('salle', MOTIF_HABITS.thomas, at, true), at)
    }

    // Inès: equal share for the first months, then no retribution at all.
    const inesAlloc = await allocate({
      companyId, ownerId, managerId: inesId, amount: inesEnvelopes[5 - month] ?? 100,
      mode: month >= 2 ? 'PART_EGALE' : 'AUCUNE', at: allocatedAt,
    })
    const inesAt = inMonth(month, int(3, 6), 15)
    await distribute(inesAlloc, recipients('cuisine', MOTIF_HABITS.ines, inesAt, false), inesAt)

    // Julien: distributes once, then leaves with an envelope still pending.
    if (month === 5 || month === 4) {
      const julienAlloc = await allocate({
        companyId, ownerId, managerId: julienId, amount: month === 5 ? 60 : 50, mode: 'AUCUNE', at: allocatedAt,
      })
      if (month === 5) {
        const at = inMonth(month, 5, 23)
        await distribute(julienAlloc, recipients('salle', MOTIF_HABITS.thomas, at, false), at)
      }
    }
    if (month === 3) await removeManager(julienId, inMonth(month, 3, 11))

    // Direct thank-yous from the owner.
    for (let n = int(1, 2); n > 0; n--) {
      const at = inMonth(month, int(8, 14), 17)
      await giveDirect({
        companyId, ownerId, employeeId: pick(presentOn(at)).id, amount: pick([10, 10, 15, 20]),
        motifId: motifId(pick(MOTIF_HABITS.owner)), at,
      })
    }

    if (month < 5) {
      await shoppingSpree({
        companyId, employeeIds: staff.map((s) => s.id), offers,
        dates: Array.from({ length: int(3, 5) }, () => inMonth(month, int(15, 27), int(11, 21))),
      })
    }
  }

  // Invite codes in every state: active, used up, expired, revoked.
  const invites = [
    { createdById: thomasId, role: 'EMPLOYEE' as const, created: 0.3, maxUses: 5, usedCount: 2, revoked: false },
    { createdById: ownerId, role: 'MANAGER' as const, created: 0.5, maxUses: 1, usedCount: 0, revoked: false },
    { createdById: inesId, role: 'EMPLOYEE' as const, created: 56, maxUses: 1, usedCount: 1, revoked: false },
    { createdById: thomasId, role: 'EMPLOYEE' as const, created: 9, maxUses: 3, usedCount: 0, revoked: false },
    { createdById: ownerId, role: 'EMPLOYEE' as const, created: 20, maxUses: 10, usedCount: 0, revoked: true },
  ]
  for (const inv of invites) {
    const createdAt = new Date(NOW - inv.created * DAY)
    await prisma.companyInviteCode.create({
      data: {
        code: inviteCode(), companyId, createdById: inv.createdById, role: inv.role,
        maxUses: inv.maxUses, usedCount: inv.usedCount, createdAt,
        expiresAt: new Date(createdAt.getTime() + DAY), // Always createdAt + 24h.
        revokedAt: inv.revoked ? new Date(createdAt.getTime() + 2 * 3_600_000) : null,
      },
    })
  }
}

// ─── Small company: Hôtel Rivage (direct owner flow, no managers) ────────────────────────────

async function seedRivage(motifId: (tag: MotifTag) => string, offers: readonly Offer[]) {
  const domain = '@hotel-rivage.test'
  const company = await prisma.company.create({
    data: { name: 'Hôtel Rivage', status: 'APPROVED', createdAt: daysAgo(100) },
  })
  const companyId = company.id

  const ownerId = await createUser({
    email: `antoine.lemaire${domain}`, role: 'OWNER', firstName: 'Antoine', lastName: 'Lemaire',
    companyId, avatar: 'av_4', createdAt: daysAgo(100), lastLoginAt: daysAgo(5, 8),
  })
  const team = [
    ['Clara', 'Dubois', 'clara.dubois'],
    ['Mehdi', 'Amrani', 'mehdi.amrani'],
    ['Jade', 'Lambert', 'jade.lambert'],
    ['Romain', 'Vidal', 'romain.vidal'],
  ] as const
  const employeeIds: string[] = []
  for (const [first, last, login] of team) {
    employeeIds.push(await createUser({
      email: `${login}${domain}`, role: 'EMPLOYEE', firstName: first, lastName: last,
      companyId, createdAt: daysAgo(95), lastLoginAt: daysAgo(int(3, 20), 20),
    }))
  }

  await buyTokens({ companyId, byId: ownerId, amount: 300, viaStripe: true, at: daysAgo(90, 9) })

  const habits: readonly MotifTag[] = ['ATTITUDE_ACCUEIL_CLIENT', 'FIDELISATION_CLIENT', 'GESTION_SITUATION_DIFFICILE', 'POLYVALENCE_ACCEPTEE', 'PONCTUALITE_PRESENCE']
  const days = Array.from({ length: 12 }, () => int(4, 85)).sort((a, b) => b - a)
  for (const day of days) {
    await giveDirect({
      companyId, ownerId, employeeId: pick(employeeIds), amount: pick([5, 10, 10, 15, 20]),
      motifId: motifId(pick(habits)), at: daysAgo(day, 19),
    })
  }
  await shoppingSpree({
    companyId, employeeIds, offers,
    dates: Array.from({ length: 3 }, () => daysAgo(int(3, 40), int(11, 21))),
  })
}

// ─── Main ────────────────────────────────────────────────────────────────────────────────────

async function main() {
  console.log('Seeding database...')

  // Wipe tables in FK-safe order.
  await prisma.redemption.deleteMany()
  await prisma.attribution.deleteMany()
  await prisma.allocation.deleteMany()
  await prisma.motif.deleteMany()
  await prisma.companyTokenPurchase.deleteMany()
  await prisma.companyInviteCode.deleteMany()
  await prisma.promoCode.deleteMany()
  await prisma.partnerOffer.deleteMany()
  await prisma.category.deleteMany()
  await prisma.passwordResetToken.deleteMany()
  await prisma.emailVerificationToken.deleteMany()
  await prisma.refreshToken.deleteMany()
  await prisma.user.deleteMany()
  await prisma.company.deleteMany()

  // Reference data: categories, motifs, catalogue.
  for (const cat of CATEGORIES) {
    await prisma.category.upsert({ where: { slug: cat.slug }, update: cat, create: cat })
  }
  const categoryId = new Map(
    (await prisma.category.findMany({ select: { id: true, slug: true } })).map((c) => [c.slug, c.id]),
  )

  await prisma.motif.createMany({ data: [...MOTIFS] })
  const motifIds = new Map(
    (await prisma.motif.findMany({ select: { id: true, tag: true } })).map((m) => [m.tag, m.id]),
  )
  const motifId = (tag: MotifTag): string => {
    const id = motifIds.get(tag)
    if (!id) throw new Error(`Motif manquant au seed : ${tag}`)
    return id
  }

  const offers: Offer[] = []
  for (const o of OFFERS) {
    const catId = categoryId.get(o.category)
    if (!catId) throw new Error(`Catégorie manquante au seed : ${o.category}`)
    const offer = await prisma.partnerOffer.create({
      data: {
        partnerName: o.partnerName, cost: o.cost, discountPercent: o.discountPercent,
        categoryId: catId, isActive: o.isActive, imageUrl: o.image ? unsplash(o.image) : null,
      },
      select: { id: true, cost: true },
    })
    await prisma.promoCode.createMany({
      data: Array.from({ length: CODES_PER_OFFER }, () => ({ code: promoCode(o.prefix), offerId: offer.id })),
      skipDuplicates: true,
    })
    if (o.isActive) offers.push(offer)
  }

  // Not backdated: admin.test.ts expects the ADMIN on the first page of /admin/users (newest first).
  const adminId = await createUser({ email: 'admin@primo.fr', role: 'ADMIN' })

  await seedComptoir(adminId, motifId, offers)
  await seedRivage(motifId, offers)

  // Admin validation queue.
  const pending = await prisma.company.create({
    data: { name: 'Boulangerie Saint-Clair', status: 'PENDING', createdAt: daysAgo(2, 8) },
  })
  await createUser({
    email: 'elise.fabre@boulangerie-saint-clair.test', role: 'OWNER', firstName: 'Élise', lastName: 'Fabre',
    companyId: pending.id, createdAt: daysAgo(2, 8), lastLoginAt: daysAgo(2, 8),
  })
  const rejected = await prisma.company.create({
    data: { name: 'Horizon Conseil', status: 'REJECTED', createdAt: daysAgo(25) },
  })
  await createUser({
    email: 'marc.olivier@horizon-conseil.test', role: 'OWNER', firstName: 'Marc', lastName: 'Olivier',
    companyId: rejected.id, createdAt: daysAgo(25), lastLoginAt: daysAgo(24),
  })
  // Registered, email verified, not attached to any company yet (role null).
  await createUser({
    email: 'paul.mercier@mail.test', role: null, firstName: 'Paul', lastName: 'Mercier',
    createdAt: daysAgo(6), lastLoginAt: daysAgo(6),
  })

  await seedTestFixtures(adminId, motifId)
  await assertLedger()
  await printSummary()
}

// ─── Test fixtures (tests/integration depends on these exact values) ─────────────────────────

async function seedTestFixtures(adminId: string, motifId: (tag: MotifTag) => string) {
  const acme = await prisma.company.create({ data: { name: 'Acme', status: 'APPROVED' } })
  const testco = await prisma.company.create({ data: { name: 'TestCo', status: 'APPROVED' } })
  await buyTokens({ companyId: acme.id, byId: adminId, amount: 100, viaStripe: false, at: new Date() })
  await buyTokens({ companyId: testco.id, byId: adminId, amount: 100, viaStripe: false, at: new Date() })

  const bossId = await createUser({ email: 'boss@acme.fr', role: 'OWNER', firstName: 'Boss', lastName: 'Acme', companyId: acme.id })
  await createUser({ email: 'test@testco.fr', role: 'OWNER', firstName: 'Test', lastName: 'Co', companyId: testco.id })
  await createUser({ email: 'manager@acme.fr', role: 'MANAGER', firstName: 'Luc', lastName: 'Acme', companyId: acme.id })
  await createUser({ email: 'manager@testco.fr', role: 'MANAGER', firstName: 'Kilian', lastName: 'TestCo', companyId: testco.id })
  const jeanId = await createUser({ email: 'jean.dupont@acme.fr', role: 'EMPLOYEE', firstName: 'Jean', lastName: 'Dupont', companyId: acme.id })
  const marieId = await createUser({ email: 'marie.martin@acme.fr', role: 'EMPLOYEE', firstName: 'Marie', lastName: 'Martin', companyId: acme.id })

  // jean +30, marie +50: the Acme pool ends at 100 - 80 = 20.
  const now = new Date()
  await giveDirect({ companyId: acme.id, ownerId: bossId, employeeId: jeanId, amount: 30, motifId: motifId('QUALITE_EXECUTION'), at: now })
  await giveDirect({ companyId: acme.id, ownerId: bossId, employeeId: marieId, amount: 50, motifId: motifId('VENTE_ADDITIONNELLE'), at: now })
}

// ─── Self-check ──────────────────────────────────────────────────────────────────────────────
// Recomputes every balance from the ledger rows. If the seed ever drifts from the business
// rules, it fails here instead of producing a demo with impossible numbers.
//   user.balance    = received attributions + retribution of distributed envelopes - redemptions
//   company.balance = purchases - envelopes not cancelled - direct attributions
async function assertLedger(): Promise<void> {
  const sumBy = <K extends string>(rows: Array<Record<K, string> & { _sum: { amount?: number | null; retributionAmount?: number | null } }>, key: K, field: 'amount' | 'retributionAmount') =>
    new Map(rows.map((r) => [r[key], r._sum[field] ?? 0]))

  const received = sumBy(await prisma.attribution.groupBy({ by: ['employeeId'], _sum: { amount: true } }), 'employeeId', 'amount')
  const spent = sumBy(await prisma.redemption.groupBy({ by: ['employeeId'], _sum: { amount: true } }), 'employeeId', 'amount')
  const retribution = sumBy(
    await prisma.allocation.groupBy({ by: ['managerId'], where: { status: 'DISTRIBUEE' }, _sum: { retributionAmount: true } }),
    'managerId', 'retributionAmount',
  )

  const errors: string[] = []
  for (const u of await prisma.user.findMany({ select: { id: true, email: true, balance: true, deletedAt: true } })) {
    // A deleted account's balance is zeroed on purpose (it dies with the account).
    const expected = u.deletedAt ? 0 : (received.get(u.id) ?? 0) + (retribution.get(u.id) ?? 0) - (spent.get(u.id) ?? 0)
    if (u.balance !== expected) errors.push(`${u.email}: balance ${u.balance}, ledger ${expected}`)
  }

  const bought = sumBy(await prisma.companyTokenPurchase.groupBy({ by: ['companyId'], _sum: { amount: true } }), 'companyId', 'amount')
  const allocated = sumBy(
    await prisma.allocation.groupBy({ by: ['companyId'], where: { status: { not: 'ANNULEE' } }, _sum: { amount: true } }),
    'companyId', 'amount',
  )
  const direct = sumBy(
    await prisma.attribution.groupBy({ by: ['companyId'], where: { allocationId: null }, _sum: { amount: true } }),
    'companyId', 'amount',
  )
  for (const c of await prisma.company.findMany({ select: { id: true, name: true, tokenBalance: true } })) {
    const expected = (bought.get(c.id) ?? 0) - (allocated.get(c.id) ?? 0) - (direct.get(c.id) ?? 0)
    if (c.tokenBalance !== expected) errors.push(`${c.name}: pool ${c.tokenBalance}, ledger ${expected}`)
  }

  if (errors.length > 0) throw new Error(`Seed incohérent avec le ledger :\n  ${errors.join('\n  ')}`)
}

async function printSummary(): Promise<void> {
  const [companies, users, attributions, redemptions, envelopes] = await Promise.all([
    prisma.company.findMany({ select: { name: true, status: true, tokenBalance: true }, orderBy: { createdAt: 'asc' } }),
    prisma.user.count(),
    prisma.attribution.count(),
    prisma.redemption.count(),
    prisma.allocation.groupBy({ by: ['status'], _count: { _all: true } }),
  ])

  console.log('✅ Seed terminé (ledger vérifié).')
  console.log(`   ${users} utilisateurs, ${attributions} attributions, ${redemptions} achats, ` +
    envelopes.map((e) => `${e._count._all} enveloppes ${e.status}`).join(', '))
  console.log('   Entreprises :')
  for (const c of companies) console.log(`     - ${c.name.padEnd(24)} ${c.status.padEnd(9)} pool ${c.tokenBalance}`)
  console.log('   Comptes démo (mot de passe : password123) :')
  console.log(`     Admin    admin@primo.fr`)
  console.log(`     Owner    camille.roche${COMPTOIR}`)
  console.log(`     Manager  thomas.girard${COMPTOIR}  (une enveloppe à distribuer)`)
  console.log(`     Employé  lea.fontaine${COMPTOIR}`)
  console.log(`     Petite structure  antoine.lemaire@hotel-rivage.test`)
  console.log('   Fixtures de test : boss@acme.fr, manager@acme.fr, jean.dupont@acme.fr, TestCo')
}

main()
  .catch((e) => {
    console.error(e)
    process.exit(1)
  })
  .finally(() => prisma.$disconnect())

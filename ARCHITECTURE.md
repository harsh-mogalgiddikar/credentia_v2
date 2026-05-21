# Credencia — Backend Architecture & System Design

> Engineering-grade breakdown of wallet, lending, treasury, repayment, and ledger systems.
> Written for institutional-scale thinking from day one.

---

## 1. Wallet Architecture

### 1.1 Wallet Taxonomy

Every wallet in the system has a distinct **role**, **custody model**, and **signing authority**.

```
┌─────────────────────────────────────────────────────────┐
│                     WALLET REGISTRY                     │
├──────────────────┬──────────────┬───────────────────────┤
│ Wallet           │ Custody      │ Purpose               │
├──────────────────┼──────────────┼───────────────────────┤
│ Treasury         │ Custodial    │ Primary capital pool  │
│ Oracle/Signer    │ Custodial    │ Signs on-chain txns   │
│ Fee Collector    │ Custodial    │ Accrues platform fees │
│ Insurance Fund   │ Custodial    │ Default coverage      │
│ Community Pool   │ Semi-custod. │ LP deposits (future)  │
│ User Wallets     │ Non-custodial│ Borrow / repay        │
└──────────────────┴──────────────┴───────────────────────┘
```

**Treasury Wallet**
- Holds all platform-owned ALGO used for loan disbursements.
- Never exposed to the internet in production (cold signing or HSM).
- Current state (Credencia): `PLATFORM_WALLET` env var — hot wallet for testnet.
- Production target: multisig (3-of-5) with hardware signers.

**Oracle / Signer Wallet**
- The "operational" hot wallet — signs and submits transactions on-chain.
- Holds minimal ALGO (just enough for tx fees + MBR costs).
- Gets topped up from treasury on a schedule, never directly holds loan capital.
- Current state: `ORACLE_MNEMONIC` env var in oracle-worker.

**Fee Collector Wallet**
- Separate address that receives origination fees, late fees, platform cuts.
- Separation ensures fee revenue is never mixed with principal.
- Allows clean accounting: gross revenue = fee wallet inflows.

**Insurance Fund Wallet**
- Pre-funded reserve (e.g., 5–10% of deployed capital).
- Activated by the risk engine on confirmed defaults.
- Replenished from a portion of fee revenue.

**User Wallets**
- Fully non-custodial — platform never holds private keys.
- Used only for: signing auth challenges (ARC-60), receiving loan disbursements, sending repayments.
- Backend tracks `wallet_address` as the immutable user identifier.

### 1.2 Fund Flow Diagram

```
[Lender Deposit] ──► [Community Pool Wallet]
                              │
                              ▼
                   [Pool Accounting Engine]
                              │
              ┌───────────────┴───────────────┐
              ▼                               ▼
    [Treasury Wallet]              [Insurance Fund]
    (Platform Capital)             (Default Reserve)
              │
    [Loan Approved]
              │
              ▼
    [Oracle Wallet signs disbursement txn]
              │
              ▼
    [User Wallet receives ALGO]
              │
    [User signs repayment txn]
              │
              ▼
    [Platform Wallet receives repayment]
              │
        ┌─────┴──────┐
        ▼            ▼
  [Principal]   [Fee Wallet]
  back to       (interest/
  treasury)      platform cut)
```

### 1.3 Custodial vs Non-Custodial Logic

| Operation | Custodial? | Who signs? |
|-----------|-----------|------------|
| Loan disbursement | Yes | Oracle wallet |
| KYC approval (on-chain) | Yes | Oracle wallet |
| Credit score update | Yes | Oracle wallet |
| Deposit to pool | No | User via Pera |
| Repayment | No | User via Pera |
| Auth challenge | No | User via Pera (ARC-60) |

The golden rule: **platform signs anything that gives money TO the user; user signs anything that gives money TO the platform.** This eliminates phishing risk — a stolen oracle key can only send ALGO out, not steal user funds.

### 1.4 Hot vs Cold Wallet Strategy

```
Phase 1 (current): Single hot wallet (oracle) = treasury + signer
Phase 2:           Treasury (cold/multisig) → tops up Oracle (hot, capped)
Phase 3:           HSM-backed signing; oracle wallet holds < 1000 ALGO max
```

**Cap the hot wallet.** If the oracle wallet is compromised, maximum exposure = its balance. Treasury (cold) is never connected to the internet.

### 1.5 Signing / Disbursement Flow (Current)

```
Admin approves loan
      │
      ▼
POST /api/loans/admin/approve/:id
      │
      ├─► DB: loan_applications.status = 'approved'
      │
      └─► BullMQ: enqueue LOAN_DISBURSEMENT job
                      │
                      ▼
             oracle-worker picks up job
                      │
                      ▼
             algosdk.makePaymentTxn(
               sender: ORACLE_ADDRESS,
               receiver: borrower_wallet,
               amount: amountMicroAlgo
             )
                      │
                      ▼
             txn.signTxn(oracle.sk)
                      │
                      ▼
             algod.sendRawTransaction(signed)
                      │
                      ▼
             DB: loan_applications.status = 'active'
```

### 1.6 Wallet Abstraction Layer (Recommended)

Instead of scattering wallet logic across routes, introduce a `WalletService`:

```javascript
class WalletService {
  async getBalance(address)           // query algod
  async transfer(to, amountMicro, memo)    // build + sign + submit
  async buildUnsignedTxn(params)      // for user-signed txns
  async topUpOracleFromTreasury()     // scheduled refill
  async getWalletRole(address)        // lookup in DB registry
}
```

All signing goes through one service — one place to add audit logging, rate limiting, and key rotation.

---

## 2. Loan System Design

### 2.1 Loan Lifecycle (State Machine)

```
                        ┌─────────────┐
                        │   PENDING   │ ◄── User submits application
                        └──────┬──────┘
                               │
                    ┌──────────┴──────────┐
                    ▼                     ▼
             ┌────────────┐        ┌──────────┐
             │  APPROVED  │        │ REJECTED │ ◄── Admin rejects
             └──────┬─────┘        └──────────┘
                    │
                    ▼ (oracle disburses ALGO)
             ┌────────────┐
             │   ACTIVE   │ ◄── Loan is live, clock ticking
             └──────┬─────┘
                    │
         ┌──────────┼──────────┐
         ▼          ▼          ▼
    ┌────────┐ ┌─────────┐ ┌──────────┐
    │ REPAID │ │DEFAULTED│ │ OVERDUE  │
    └────────┘ └─────────┘ └──────────┘
                                │
                    grace period expires
                                ▼
                          ┌──────────┐
                          │DEFAULTED │
                          └──────────┘
```

**State transition rules (enforced in backend, NOT frontend):**
- `pending → approved`: only by admin (requireAdmin middleware)
- `pending → rejected`: only by admin
- `approved → active`: only by oracle-worker after on-chain disbursement confirmed
- `active → repaid`: only after repayment txn confirmed on Algorand
- `active → overdue`: automated daily cron (jobs-worker)
- `overdue → defaulted`: after configurable grace period (e.g., 7 days)

### 2.2 Interest Calculation

**Current formula** (basis points, prorated):
```javascript
function calcRepayment(principalMicro, interestBps, tenureDays) {
  const annualRate = interestBps / 10000;          // e.g., 1000bps = 10% APR
  const proratedRate = annualRate * (tenureDays / 365);
  const interest = Math.ceil(principalMicro * proratedRate);
  return principalMicro + interest;
}
```

**Production extensions needed:**
```
Simple interest (current):  P × r × t
Compound interest:          P × (1 + r/n)^(n×t) - P
Reducing balance:           Payment = P × [r(1+r)^n] / [(1+r)^n - 1]
Late fee:                   flat_fee_micro + daily_penalty × overdue_days
```

Store `interest_bps` per loan in DB — never recalculate from config, rates can change. The rate locked at application time is the contract rate.

### 2.3 Repayment Tracking

Every repayment must be:
1. **Verified on-chain** — txId confirmed via `algosdk.waitForConfirmation`
2. **Recorded in DB** — `repayments` table with txId, amount, timestamp
3. **Reconciled** — total repaid vs total owed

```
loan.amount_owed = calcRepayment(amount_algo, interest_bps, tenure_days)
loan.amount_repaid = SUM(repayments.amount WHERE loan_id = loan.id)
loan.balance_remaining = loan.amount_owed - loan.amount_repaid
```

**Partial repayment support:**
- Track `amount_repaid` on the loan record (currently not fully implemented)
- Accept any payment ≥ minimum installment
- Only mark `status = 'repaid'` when `balance_remaining ≤ dust_threshold` (e.g., 100 microALGO)
- Each partial payment = one row in `repayments` table

### 2.4 Default & Late Payment Handling

```
Day 0:         Loan disbursed → status = 'active'
Day N:         tenure_days reached → cron flags as 'overdue'
Day N+1..N+7:  Grace period — send reminders, status stays 'overdue'
Day N+8:       status = 'defaulted'
               → credit score -200
               → insurance fund triggered (if available)
               → legal/collections flag added to user record
```

**Late fee calculation:**
```javascript
const overdueDays = Math.max(0, daysSinceDue);
const lateFee = LATE_FEE_FLAT_MICRO + (overdueDays * DAILY_PENALTY_MICRO);
const totalOwed = principalPlusInterest + lateFee;
```

### 2.5 Loan Ledgering & Capital Source Tagging

Every loan must record where the capital came from. This matters critically once community pools are active:

```sql
-- loan_applications additions:
capital_source    ENUM('treasury', 'pool', 'hybrid')
treasury_portion  BIGINT DEFAULT 0   -- microALGO from treasury
pool_portion      BIGINT DEFAULT 0   -- microALGO from community pool
pool_id           UUID REFERENCES pools(id)
```

This allows:
- Repayments to be split correctly (treasury gets its portion back, pool gets its portion)
- Risk exposure calculated per capital source
- Yield attributed correctly to LP holders vs platform

---

## 3. Database Architecture

### 3.1 Core Schema

```sql
-- ── USERS ───────────────────────────────────────────────────────────────
CREATE TABLE users (
  wallet_address    TEXT PRIMARY KEY,          -- Algorand base32 address
  role              TEXT NOT NULL DEFAULT 'borrower',
  kyc_status        TEXT NOT NULL DEFAULT 'pending',
  kyc_tier          INT  NOT NULL DEFAULT 0,
  business_name     TEXT,
  gstin             TEXT,
  rejection_reason  TEXT,
  risk_score        INT  DEFAULT 700,
  is_blacklisted    BOOLEAN DEFAULT FALSE,
  created_at        TIMESTAMPTZ DEFAULT NOW(),
  updated_at        TIMESTAMPTZ DEFAULT NOW()
);

-- ── WALLETS (multi-wallet per user, future) ──────────────────────────────
CREATE TABLE wallets (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  wallet_address    TEXT NOT NULL REFERENCES users(wallet_address),
  label             TEXT,                      -- 'primary', 'secondary'
  is_primary        BOOLEAN DEFAULT TRUE,
  chain             TEXT DEFAULT 'algorand',
  created_at        TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX idx_wallets_address ON wallets(wallet_address);

-- ── LOAN APPLICATIONS ────────────────────────────────────────────────────
CREATE TABLE loan_applications (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  wallet_address    TEXT NOT NULL REFERENCES users(wallet_address),
  amount_algo       BIGINT NOT NULL,           -- microALGO
  tenure_days       INT NOT NULL,
  interest_bps      INT NOT NULL,
  purpose           TEXT,
  status            TEXT NOT NULL DEFAULT 'pending',
  capital_source    TEXT DEFAULT 'treasury',
  treasury_portion  BIGINT DEFAULT 0,
  pool_portion      BIGINT DEFAULT 0,
  on_chain_loan_id  INT,
  disbursement_tx_id TEXT,
  disbursement_at   TIMESTAMPTZ,
  due_date          TIMESTAMPTZ,
  created_at        TIMESTAMPTZ DEFAULT NOW(),
  updated_at        TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX idx_loans_wallet   ON loan_applications(wallet_address);
CREATE INDEX idx_loans_status   ON loan_applications(status);
CREATE INDEX idx_loans_due_date ON loan_applications(due_date);

-- ── REPAYMENTS ───────────────────────────────────────────────────────────
CREATE TABLE repayments (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  loan_id           UUID NOT NULL REFERENCES loan_applications(id),
  wallet_address    TEXT NOT NULL,
  amount_micro      BIGINT NOT NULL,           -- microALGO paid
  tx_id             TEXT UNIQUE NOT NULL,       -- Algorand txId
  confirmed_round   BIGINT,
  type              TEXT DEFAULT 'full',        -- 'partial' | 'full' | 'late'
  late_fee_micro    BIGINT DEFAULT 0,
  principal_micro   BIGINT DEFAULT 0,
  interest_micro    BIGINT DEFAULT 0,
  created_at        TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX idx_repayments_loan ON repayments(loan_id);

-- ── DEPOSITS (pool shadow table) ─────────────────────────────────────────
CREATE TABLE deposits (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  wallet_address    TEXT NOT NULL,
  amount_algo       BIGINT NOT NULL,           -- microALGO
  action            TEXT NOT NULL,             -- 'deposit' | 'withdrawal'
  tx_id             TEXT UNIQUE NOT NULL,
  confirmed_round   BIGINT,
  pool_id           UUID,                      -- NULL = treasury pool
  created_at        TIMESTAMPTZ DEFAULT NOW()
);

-- ── INTERNAL LEDGER ──────────────────────────────────────────────────────
CREATE TABLE ledger_entries (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  entry_type        TEXT NOT NULL,             -- see section 4
  debit_account     TEXT NOT NULL,             -- account code
  credit_account    TEXT NOT NULL,
  amount_micro      BIGINT NOT NULL,
  reference_id      UUID,                      -- loan_id, repayment_id, etc.
  reference_type    TEXT,                      -- 'loan', 'repayment', 'deposit'
  memo              TEXT,
  created_at        TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX idx_ledger_ref ON ledger_entries(reference_id);

-- ── TREASURY ACCOUNTS ────────────────────────────────────────────────────
CREATE TABLE treasury_accounts (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_code      TEXT UNIQUE NOT NULL,      -- 'TREASURY', 'FEES', 'INSURANCE'
  label             TEXT NOT NULL,
  balance_micro     BIGINT NOT NULL DEFAULT 0,
  wallet_address    TEXT,                      -- on-chain address if applicable
  updated_at        TIMESTAMPTZ DEFAULT NOW()
);

-- ── POOL SHARES (future) ─────────────────────────────────────────────────
CREATE TABLE pool_shares (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  pool_id           UUID NOT NULL,
  wallet_address    TEXT NOT NULL,
  shares            NUMERIC(30, 8) NOT NULL,   -- LP token units
  nav_at_entry      NUMERIC(20, 8),            -- NAV per share at deposit time
  created_at        TIMESTAMPTZ DEFAULT NOW(),
  updated_at        TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(pool_id, wallet_address)
);

-- ── RISK METRICS ─────────────────────────────────────────────────────────
CREATE TABLE risk_metrics (
  wallet_address    TEXT PRIMARY KEY REFERENCES users(wallet_address),
  credit_score      INT DEFAULT 700,
  total_loans       INT DEFAULT 0,
  active_loans      INT DEFAULT 0,
  repaid_loans      INT DEFAULT 0,
  defaulted_loans   INT DEFAULT 0,
  total_borrowed    BIGINT DEFAULT 0,          -- microALGO, lifetime
  total_repaid      BIGINT DEFAULT 0,
  max_loan_amount   BIGINT DEFAULT 5000000,    -- microALGO ceiling
  risk_tier         TEXT DEFAULT 'standard',   -- 'premium' | 'standard' | 'restricted'
  updated_at        TIMESTAMPTZ DEFAULT NOW()
);

-- ── AUDIT LOG ────────────────────────────────────────────────────────────
CREATE TABLE audit_log (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  actor             TEXT NOT NULL,             -- wallet_address or 'system'
  action            TEXT NOT NULL,             -- 'loan.approve', 'kyc.reject', etc.
  target_type       TEXT,                      -- 'loan', 'user', etc.
  target_id         TEXT,
  payload           JSONB,                     -- full request snapshot
  ip_address        TEXT,
  created_at        TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX idx_audit_actor  ON audit_log(actor);
CREATE INDEX idx_audit_action ON audit_log(action);
CREATE INDEX idx_audit_time   ON audit_log(created_at DESC);
```

### 3.2 Table Relationships

```
users (1) ──────────── (N) loan_applications
users (1) ──────────── (N) deposits
users (1) ──────────── (1) risk_metrics
users (1) ──────────── (N) wallets

loan_applications (1) ── (N) repayments
loan_applications (N) ── (1) pool_shares [via pool_id]

ledger_entries ──────── references any table via (reference_id, reference_type)
audit_log ───────────── references any table via (target_id, target_type)
treasury_accounts ───── updated by ledger_entries
```

---

## 4. Internal Ledger System

### 4.1 Why Internal Ledger > Blockchain Balance

Blockchain is the **settlement layer**, not the **accounting layer**.

Problems with relying only on on-chain balances:
- No memo/context — a payment of 5 ALGO tells you nothing about which loan it's for
- No atomicity — DB write and chain event can desync (network error after tx confirmed)
- No double-entry — can't detect internal inconsistencies
- No offline reconciliation — need an indexer running 24/7

The internal ledger is the **source of truth**. On-chain txIds are just **receipts**.

### 4.2 Double-Entry Accounting

Every money movement = exactly one debit and one credit. Accounts never go out of balance.

**Chart of Accounts:**
```
ASSETS:
  TREASURY         — Platform capital (ALGO held)
  LOANS_RECEIVABLE — Outstanding loan principal
  FEES_RECEIVABLE  — Accrued but uncollected fees
  INSURANCE_FUND   — Default reserve

LIABILITIES:
  POOL_DEPOSITS    — LP holder deposits (owed back to lenders)
  BORROWER_CREDIT  — Approved but undisbursed loan amounts

REVENUE:
  INTEREST_INCOME  — Earned interest
  FEE_INCOME       — Origination, late fees

EXPENSES:
  LOAN_LOSSES      — Confirmed defaults (bad debt expense)
  INSURANCE_PAYOUT — Insurance fund withdrawals
```

**Example — Loan Disbursement:**
```
Event: ◎ 5 ALGO loan disbursed to borrower

DEBIT  LOANS_RECEIVABLE   5_000_000   (asset increases: we are owed money)
CREDIT TREASURY           5_000_000   (asset decreases: cash went out)
```

**Example — Repayment Received:**
```
Event: Borrower repays ◎ 5.1 ALGO (◎ 5 principal + ◎ 0.1 interest)

DEBIT  TREASURY           5_100_000   (cash in)
CREDIT LOANS_RECEIVABLE   5_000_000   (receivable cleared)
CREDIT INTEREST_INCOME      100_000   (revenue recognized)
```

**Example — Default:**
```
Event: Loan confirmed defaulted, ◎ 5 ALGO unrecoverable

DEBIT  LOAN_LOSSES        5_000_000   (expense: bad debt)
CREDIT LOANS_RECEIVABLE   5_000_000   (receivable written off)

--- If insurance fund covers it: ---
DEBIT  TREASURY           5_000_000   (insurance payout in)
CREDIT INSURANCE_FUND     5_000_000   (reserve depleted)
```

### 4.3 Ledger Consistency Rules

```javascript
// Every ledger write MUST satisfy:
assert(entry.debit_account !== entry.credit_account);
assert(entry.amount_micro > 0);
assert(entry.reference_id !== null); // always tied to a business event

// Balance invariant (checked by reconciliation job):
// SUM(debits to TREASURY) - SUM(credits to TREASURY)
// must equal actual on-chain balance of platform wallet
// (within dust tolerance ± 1000 microALGO for tx fees)
```

### 4.4 Reconciliation Service

Runs daily:
```
1. Query SUM of all ledger_entries affecting TREASURY account
2. Query algod for platform wallet on-chain balance  
3. If |internal_balance - onchain_balance| > DUST_THRESHOLD:
   → alert ops team
   → flag discrepancy in audit_log
   → do NOT auto-correct (manual review required)
```

This catches:
- Transactions that hit the chain but DB write failed
- Manual sends from the wallet outside the system
- Fee deductions from algod (tx fees reduce balance slightly)

---

## 5. Treasury Management

### 5.1 Capital State Model

At any point in time, treasury capital exists in one of four states:

```
Total Treasury Capital
+-- Available Liquidity      (undeployed, ready to lend)
+-- Deployed Capital         (in active loans: status='active')
+-- Committed Capital        (approved but not yet disbursed: status='approved')
+-- Reserved Capital         (insurance fund + fee reserve)

Equation:
Total = Available + Deployed + Committed + Reserved
```

This equation must balance at all times. Any discrepancy = reconciliation alert.

### 5.2 Available Liquidity Calculation

```javascript
// Computed from ledger, NOT from on-chain balance directly
const available = treasury.balance
  - SUM(active_loans.amount_algo)      // deployed
  - SUM(approved_loans.amount_algo)    // committed but not sent
  - insurance_fund.balance             // reserved
  - fee_reserve.balance;               // operational reserve
```

The pool stats endpoint (`/api/pool/stats`) should use this formula,
not just raw deposit - loan arithmetic.

### 5.3 Risk Exposure Calculations

```
Concentration Risk:
  max single borrower exposure = 20% of total deployed capital

Sector Risk:
  max exposure to one business category = 40% of portfolio

Utilization Target:
  healthy range = 60�80% utilization
  above 90% = freeze new loan approvals
  below 40% = reduce interest rates to attract borrowers

Default Rate:
  rolling 90-day default rate = defaulted_loans / total_loans
  if > 5%: tighten underwriting, reduce max loan amounts
```

### 5.4 Treasury Account Tracking (DB Implementation)

```sql
-- Materialized view for real-time treasury snapshot
CREATE MATERIALIZED VIEW treasury_snapshot AS
SELECT
  (SELECT balance_micro FROM treasury_accounts WHERE account_code = 'TREASURY') AS total_capital,
  (SELECT COALESCE(SUM(amount_algo), 0) FROM loan_applications WHERE status = 'active') AS deployed,
  (SELECT COALESCE(SUM(amount_algo), 0) FROM loan_applications WHERE status = 'approved') AS committed,
  (SELECT balance_micro FROM treasury_accounts WHERE account_code = 'INSURANCE') AS insurance_reserve,
  NOW() AS snapshot_at;

-- Refresh every 5 minutes via cron job
REFRESH MATERIALIZED VIEW CONCURRENTLY treasury_snapshot;
```

---

## 6. Community Pool Design (Future)

### 6.1 Core Concept

Community pools allow external lenders to deposit capital and earn yield
proportional to their share of the pool. The platform acts as pool manager,
allocating deposits into loans and distributing interest back to LP holders.

```
Lender deposits ? 100 ALGO
    ? Pool mints 100 LP shares (at NAV = 1.00 ALGO/share)
    ? Pool deploys capital into loans
    ? Interest accrues: NAV rises to 1.08 ALGO/share
    ? Lender withdraws: burns 100 shares, receives ? 108 ALGO
    ? Platform keeps origination/management fee
```

### 6.2 NAV (Net Asset Value) Calculation

```
Pool NAV = Total Pool Assets / Total Shares Outstanding

Total Pool Assets = 
    cash_in_pool                        (uninvested deposits)
  + SUM(active_loan_principal)          (receivables at book value)
  + SUM(accrued_interest)               (earned but not collected)
  - SUM(expected_losses)                (risk-adjusted write-downs)

NAV per share = Total Pool Assets / shares_outstanding
```

NAV must be recalculated:
- On every deposit (before minting new shares)
- On every withdrawal (before burning shares)
- Daily for reporting

### 6.3 LP Deposit Flow

```
User calls POST /api/pool/deposit { amountAlgo: 100 }
    �
    +-? Build payment txn: user ? pool_wallet (user signs via Pera)
    �
    +-? On confirmation:
    �       current_nav = calculateNAV(pool_id)
    �       shares_to_mint = amountAlgo / current_nav
    �
    +-? DB writes (atomic transaction):
            INSERT deposits (...)
            INSERT/UPDATE pool_shares SET shares += shares_to_mint
            INSERT ledger_entries (DEBIT: POOL_CASH, CREDIT: POOL_DEPOSITS)
```

### 6.4 Yield Distribution Model

Two approaches � pick one, don't mix:

**Model A: NAV Appreciation (current path)**
- No explicit yield payments
- NAV rises as interest accrues
- Lenders profit by withdrawing at higher NAV than entry
- Simpler: no distribution logic needed

**Model B: Periodic Yield Distribution**
- Every epoch (e.g., weekly): calculate interest earned
- Distribute pro-rata to all LP holders
- Requires per-holder yield tracking and on-chain payments
- Complex but more intuitive for non-crypto lenders

Recommendation: **Model A first** � less moving parts, fewer on-chain txns.

### 6.5 Withdrawal Logic

```
User calls POST /api/pool/withdraw { amountAlgo: 108 }
    �
    +-? Calculate shares to burn:
    �       current_nav = calculateNAV(pool_id)
    �       shares_to_burn = amountAlgo / current_nav
    �
    +-? Check pool has sufficient liquidity (not all deployed)
    �       if pool_cash < amountAlgo: return 429 "Insufficient liquidity"
    �
    +-? Oracle sends ALGO: pool_wallet ? user_wallet
    �
    +-? DB writes:
            UPDATE pool_shares SET shares -= shares_to_burn
            INSERT deposits (action='withdrawal')
            INSERT ledger_entries (DEBIT: POOL_DEPOSITS, CREDIT: POOL_CASH)
```

### 6.6 Pool Separation from Treasury

Critical: pool capital and treasury capital must NEVER mix:

```
Separate wallet addresses: pool_wallet ? platform_wallet
Separate DB accounts:      POOL_CASH ? TREASURY in ledger
Separate loan tagging:     loan.capital_source = 'pool' or 'treasury'
Separate repayment routing: repayments split by capital_source portion
```

If a loan is hybrid (both treasury + pool funded), repayments are split:
```javascript
const treasuryRepay = repaymentAmount * (treasuryPortion / totalLoan);
const poolRepay     = repaymentAmount * (poolPortion / totalLoan);
// Interest split proportionally as well
```

---

## 7. Backend Services Architecture

### 7.1 Recommended Service Map

```
+-----------------------------------------------------------------+
�                        API GATEWAY (Express)                    �
+----------------------------------------------------------------�
� Auth    � Loan     � Pool     � KYC      � Admin    � Score    �
� Service � Service  � Service  � Service  � Service  � Service  �
+----------------------------------------------------------------+
     �         �          �          �          �          �
     ?         ?          ?          ?          ?          ?
+----------------------------------------------------------------+
�                     SHARED INFRASTRUCTURE                      �
�  WalletService � LedgerService � RiskEngine � AuditService     �
+----------------------------------------------------------------+
                           �
              +------------+--------------+
              ?            ?              ?
         [Supabase]     [Redis]       [Algorand]
          (DB)          (Queue)       (Chain)
```

### 7.2 Service Responsibilities

**AuthService**
```
- Generate + store nonces (Redis, 5min TTL)
- Verify Ed25519 signatures (tweetnacl, ARC-60 MX prefix)
- Create/destroy sessions (connect-redis)
- Resolve admin status from ADMIN_ADDRESSES
- Rate limit: 5 nonce requests per IP per minute
```

**LoanService**
```
- Accept and validate loan applications
- Enforce borrower eligibility (KYC verified, no active loan, credit score = threshold)
- Apply interest rate from TENURE_RATES config (locked at application time)
- Coordinate state transitions via atomic DB updates
- Enforce: one active loan per borrower at a time
- Expose: my-loans, pending queue, full history (admin), users-overview (admin)
```

**WalletService**
```
- Abstract all algod interactions
- Build unsigned txns for user signing (deposit, repayment)
- Sign and submit oracle txns (disbursement, KYC registration)
- Maintain oracle wallet balance > MINIMUM_ALGO threshold
- All transfers ? write to ledger atomically
```

**LedgerService**
```
- Write double-entry journal entries
- Never let debit_account = credit_account
- Maintain balance totals on treasury_accounts table
- Expose: account balance query, entry history, reconciliation report
- Run nightly: cross-check ledger vs on-chain balance
```

**TreasuryService**
```
- Compute available liquidity from ledger (not raw on-chain)
- Approve/reject capital allocation requests from LoanService
- Maintain concentration limits (single borrower, sector)
- Track deployed vs available vs reserved capital
- Alert when utilization > 90% or insurance fund < 5% of deployed
```

**PoolService**
```
- Handle LP deposits and withdrawals
- Calculate and update NAV per share on every operation
- Mint/burn pool shares in pool_shares table
- Route pool capital to LoanService for hybrid loans
- Distribute repayment proceeds back to pool
```

**RepaymentService**
```
- Build repayment txns for user signing (principal + interest + late fees)
- Verify on-chain confirmation before DB write
- Split repayment between principal, interest, fees
- If capital_source = hybrid: route portions back to treasury and pool
- Trigger credit score update on successful repayment
- Detect partial payments, update loan balance_remaining
```

**RiskEngine**
```
- Calculate credit score from loan history (base 700, �deltas)
- Enforce max_loan_amount per borrower tier
- Flag overdue loans via daily cron
- Transition overdue ? defaulted after grace period
- Trigger insurance fund on confirmed default
- Block new loans if platform utilization > 90%
- Produce risk reports: default rate, concentration, exposure by tier
```

**KYCService**
```
- Accept KYC submissions (currently manual admin review)
- Future: webhook receiver for Sandbox/DigiLocker/KYC API responses
- Update user kyc_status, kyc_tier, role
- Write audit_log entry on every KYC decision
- Optionally: register KYC tier on-chain via oracle call
```

**AuditService**
```
- Write to audit_log on every sensitive operation:
    admin actions, KYC decisions, loan approvals/rejections,
    wallet transfers, config changes
- Never throw errors � audit writes are fire-and-forget
- Retain minimum 7 years for regulatory compliance
- Expose: audit trail query for admin dashboard
```

---

## 8. Security Considerations

### 8.1 Replay Protection

**Nonce system (current):**
```
1. Client: GET /api/auth/nonce ? server returns UUID nonce
2. Server: stores nonce in Redis with 5min TTL (key: nonce:{address})
3. Client: signs nonce with Pera wallet
4. Server: verifies signature, deletes nonce from Redis immediately
5. Server: nonce can only be used once � replaying fails
```

**Repayment txn replay:**
- `tx_id` has UNIQUE constraint in `repayments` table
- Submitting the same Algorand txId twice ? DB unique violation ? 400 error
- On-chain: Algorand itself rejects duplicate txIds (built into protocol)

### 8.2 Wallet Signature Verification

Current implementation correctly handles ARC-60:
```javascript
// Pera prepends 'MX' bytes before Ed25519 signing
const MX = Buffer.from([0x4d, 0x58]);
const msg = Buffer.from(`CreditFlow login:\n${nonce}`, 'utf8');
const signBytes = Buffer.concat([MX, msg]);

// Verify with tweetnacl
const pubKey = algosdk.decodeAddress(address).publicKey;
const valid = nacl.sign.detached.verify(signBytes, signature, pubKey);
```

Never trust the address claimed in the request body � always derive it from
the verified public key that matches the signature.

### 8.3 Loan Fraud Prevention

```
Rule 1: One active loan per borrower
  ? Enforced: check status IN ('pending','approved','active') before applying

Rule 2: Max loan amount by KYC tier
  ? tier 0: max ? 5 ALGO (testing)
  ? tier 1: max ? 50 ALGO
  ? tier 2: max ? 500 ALGO (verified business)

Rule 3: Minimum credit score to borrow
  ? Default threshold: 600
  ? Below threshold: application rejected by LoanService before reaching admin

Rule 4: Blacklist check
  ? users.is_blacklisted = TRUE ? all routes return 403

Rule 5: KYC required
  ? kyc_status must be 'verified' for loan application
  ? role must be 'borrower' or 'both'

Rule 6: Admin cannot approve their own loan
  ? ADMIN_ADDRESSES check: if loan.wallet_address in adminAddresses ? block
```

### 8.4 Rate Limiting

```javascript
// Per-endpoint limits (express-rate-limit):
POST /api/auth/nonce:     5 req / 1min  per IP
POST /api/auth/verify:    5 req / 1min  per IP
POST /api/loans/apply:    3 req / 1hr   per session
GET  /api/pool/stats:     60 req / 1min per IP (public endpoint)
POST /api/pool/deposit:   10 req / 1hr  per session
Admin endpoints:          30 req / 1min per session
```

### 8.5 Admin Controls & Internal Permissions

```javascript
// Middleware chain example:
router.post('/admin/approve/:id',
  requireAuth,         // session exists
  requireAdmin,        // address in ADMIN_ADDRESSES
  requireAuditLog,     // write audit entry before proceeding
  loanApproveHandler
);

// requireAdmin:
const adminAddresses = process.env.ADMIN_ADDRESSES.split(',').map(a => a.trim());
if (!adminAddresses.includes(req.session.address)) {
  return res.status(403).json({ error: 'Admin access required' });
}
```

**Multi-admin support:** ADMIN_ADDRESSES is comma-separated � current implementation
supports unlimited admins with equal privileges. Future: role-based (super-admin,
loan-officer, kyc-reviewer) via a `admin_roles` table.

### 8.6 Transaction Signing Security

```
Never log mnemonics or private keys.
Never store mnemonics in DB � only in env vars / secrets manager.
Never expose oracle address balance to public API.
Always verify txn receiver matches expected address before signing.
Implement txn amount caps: oracle cannot sign txn > MAX_SINGLE_DISBURSE.

Signing validation in oracle-worker:
  if (job.amountMicroAlgo > MAX_SINGLE_DISBURSE_MICRO) {
    throw new Error('Disbursement exceeds single-txn cap � manual review required');
  }
```

---

## 9. Smart Contract vs Backend Responsibilities

### 9.1 What Stays Centralized (Phase 1�2)

Keep centralized anything that is complex to audit on-chain or requires
subjective human judgment:

| Concern | Location | Reason |
|---------|----------|--------|
| KYC approval decision | Backend (admin) | Requires human review of documents |
| Loan underwriting | Backend | Complex risk calculation, DB joins |
| Interest rate setting | Backend config | Dynamic, market-driven |
| Credit scoring | Backend | Multi-factor, not deterministic |
| Default declaration | Backend cron | Grace period logic, notifications |
| Fund routing logic | Backend | Split between treasury/pool |
| Admin access control | Backend | ADMIN_ADDRESSES env var |

### 9.2 What Goes On-Chain

Keep on-chain anything that requires **trustless verifiability**:

| Concern | Location | Reason |
|---------|----------|--------|
| Loan disbursement txn | Algorand | Immutable proof of funds received |
| Repayment txn | Algorand | Immutable proof of payment |
| KYC tier registration | Smart contract | Borrower can prove KYC to any DApp |
| Credit score | Smart contract (box) | Portable reputation, cross-platform |
| LP share tokens | ASA / smart contract | Tradeable, auditable |
| Pool balance | Smart contract | Trustless for depositors |

### 9.3 What NOT to Decentralize Too Early

```
? Interest rate calculation: Too complex for on-chain math initially
? Admin approval: Can't put KYC docs on-chain (privacy)
? Risk engine: Requires DB queries across loan history
? Default handling: Needs off-chain evidence, grace periods
? Session management: Web2 UX requirement � on-chain sessions are impractical
? Partial repayment tracking: Multi-step state, better in DB
```

Rule: **Decentralize the settlement, not the logic.** Move computation on-chain
only when you need censorship resistance or trustless composability.

---

## 10. Scalability Roadmap

### Phase 1 � Treasury-Funded Centralized Loans (Current)
```
Architecture: Monolith Express API + BullMQ workers + Supabase
Capital source: Single platform treasury wallet
Loan approval: Manual admin via dashboard
Disbursement: Oracle hot wallet signs payments
Repayment: User signs ALGO payment to platform wallet
Scale ceiling: ~100 active loans, limited by manual admin bandwidth
```

### Phase 2 � Internal Accounting & Audit Infrastructure
```
Add: LedgerService with double-entry journal
Add: TreasuryService with capital state tracking
Add: AuditService writing to audit_log on all admin actions
Add: RepaymentService with partial repayment support
Add: Automated overdue ? defaulted cron job
Add: Risk tier system (credit score thresholds per tier)
Add: Hot wallet cap enforcement in oracle-worker
Scale ceiling: ~1000 active loans, still human-approved
```

### Phase 3 � Vault Architecture & Multi-Wallet Separation
```
Add: Separate fee wallet, insurance wallet addresses
Add: WalletService abstraction layer
Add: Treasury (cold/multisig) ? Oracle (hot, capped) top-up automation
Add: Reconciliation service (nightly ledger vs on-chain check)
Add: Admin role system (loan-officer, kyc-reviewer, super-admin)
Add: Webhook receiver for external KYC APIs (Sandbox India, DigiLocker)
Scale ceiling: ~5000 active loans, semi-automated underwriting
```

### Phase 4 � Community Liquidity Pools
```
Add: PoolService with NAV calculation
Add: pool_shares table + LP deposit/withdrawal flows
Add: Capital source tagging on all loans (treasury/pool/hybrid)
Add: Repayment splitting by capital source
Add: Pool accounting isolation from treasury
Add: LP yield via NAV appreciation model
Scale ceiling: Unlimited deposits, constrained by loan demand
```

### Phase 5 � Automated Capital Allocation
```
Add: RiskEngine auto-scoring (ML model or rule-based)
Add: Auto-approval for low-risk loans within credit score/tier thresholds
Add: Dynamic interest rate pricing (risk-based pricing)
Add: Portfolio rebalancing: auto-shift capital between pools
Add: Liquidation engine for defaulted collateral (if collateral added later)
Scale ceiling: Fully automated underwriting for standard profiles
```

### Phase 6 � Hybrid Decentralized Infrastructure
```
Migrate: Pool accounting to smart contract (ARC-4 pool contract)
Migrate: LP share tokens to ASAs (on-chain tradeable)
Migrate: Credit score fully on-chain (currently partially done)
Add: Cross-chain collateral bridges (ETH, BTC-wrapped)
Add: Governance token for pool parameter voting
Add: Institutional API (REST + webhooks for B2B lenders)
Keep: KYC, risk engine, admin in centralized backend
```

---

## 11. Recommended Tech Stack

### 11.1 Current Stack (Credencia)

| Layer | Technology | Notes |
|-------|-----------|-------|
| API | Node.js 22 + Express 4 | Sufficient for current scale |
| Queue | BullMQ 5 + Redis 7 | Excellent for job isolation |
| Database | Supabase (PostgreSQL) | RLS, realtime, managed |
| Wallet auth | tweetnacl + algosdk v3 | ARC-60 compliant |
| Session | connect-redis + express-session | Persistent across restarts |
| Blockchain | Algorand testnet (AlgoNode) | Low fees, fast finality |
| Frontend | React 18 + Vite 5 | Irrelevant to backend |
| Containers | Docker + docker-compose | Local dev orchestration |

### 11.2 Recommended Additions by Phase

**Phase 2 additions:**
```
Rate limiting:    express-rate-limit (already exists in most Express stacks)
Validation:       zod (schema validation on all request bodies)
Logging:          pino (structured JSON logs, better than console.log)
Monitoring:       Sentry (error tracking) + DataDog or Grafana Cloud
Secret mgmt:      HashiCorp Vault or AWS Secrets Manager (replace .env)
```

**Phase 3 additions:**
```
Task scheduler:   BullMQ repeatable jobs (already partially done)
Reconciliation:   Custom Node.js service (nightly cron)
KYC API:          Sandbox India (aadhaar + PAN + GST verification)
Alerting:         PagerDuty or OpsGenie for critical balance alerts
```

**Phase 4 additions:**
```
Analytics DB:     TimescaleDB (time-series for NAV, yield tracking)
Cache layer:      Redis for NAV + pool stats (5min TTL)
Message bus:      Redis Pub/Sub or Kafka for cross-service events
Indexer:          Conduit (Algorand's official indexer) for txn ingestion
```

**Phase 5�6 additions:**
```
ML risk engine:   Python FastAPI sidecar (scikit-learn / XGBoost)
Smart contracts:  AlgoPy (PuyaPy) � already partially implemented
Chain indexing:   Conduit + TimescaleDB pipeline
Governance:       Snapshot.js or on-chain ARC-4 voting contract
Audit storage:    Immutable append-only log (WORM S3 or Arweave)
```

---

## 12. Real-World Architecture Inspiration

### 12.1 vs Traditional Fintech Lenders (Lendingkart, KreditBee)

| Aspect | Fintech Lender | Credencia |
|--------|---------------|-----------|
| Disbursement | Bank NEFT/IMPS | Algorand blockchain txn |
| Auth | Aadhaar OTP / mobile | Pera Wallet signature (ARC-60) |
| Credit score | CIBIL API | On-chain box storage + DB |
| Repayment | NACH mandate (auto-debit) | User-initiated ALGO txn |
| Settlement | T+1 bank settlement | ~4 second Algorand finality |
| Audit trail | Bank statement | Immutable blockchain + audit_log |
| Accounting | Core Banking System (Finacle) | Internal ledger (PostgreSQL) |

**Key lesson from fintechs:** They obsess over reconciliation. Every rupee is tracked
in their core banking system independently of the payment network. Credencia needs the
same: `ledger_entries` is the core banking equivalent.

### 12.2 vs Hedge Fund Infrastructure

Hedge funds manage the treasury side of this system at scale:

```
Hedge Fund concept ? Credencia equivalent:
-----------------------------------------
Portfolio          ? Loan book (deployed capital)
NAV calculation    ? Pool NAV per share
Risk limits        ? Utilization caps, concentration limits
Prime brokerage    ? Algorand (settlement infrastructure)
Fund admin         ? Internal ledger + reconciliation service
Investor reporting ? Admin dashboard + pool position endpoints
Drawdown policy    ? Insurance fund activation threshold
```

**Key lesson from hedge funds:** They separate the **fund accounting** (NAV, P&L)
from **portfolio management** (what to buy/sell). Credencia needs the same separation:
LedgerService owns accounting, LoanService owns underwriting decisions.

### 12.3 vs DeFi Lending Protocols (Aave, Compound)

| Aspect | DeFi Protocol | Credencia |
|--------|--------------|-----------|
| KYC | None (permissionless) | Admin-reviewed |
| Credit scoring | None (overcollateralized) | On-chain + DB score |
| Collateral | Crypto (150%+ overcollateral) | None (unsecured, trust-based) |
| Governance | Token voting | Admin wallets |
| Interest rates | Algorithmic (utilization curve) | Fixed BPS per tenure |
| Liquidation | Automated, instant | Manual default process |
| Transparency | Full on-chain | Partial (disbursement on-chain) |
| Capital source | LP tokens | Treasury + community pool |

**Key lesson from DeFi:** The utilization-based interest rate model is elegant.
As utilization rises, rates rise automatically to attract more liquidity and reduce
borrowing demand. Credencia should implement this in Phase 5:

```javascript
// Compound-style interest rate model
function getDynamicRate(utilizationBps) {
  const OPTIMAL_UTIL = 8000; // 80%
  const BASE_RATE    = 300;  // 3% APR
  const SLOPE1       = 700;  // up to optimal
  const SLOPE2       = 5000; // above optimal (steep)

  if (utilizationBps <= OPTIMAL_UTIL) {
    return BASE_RATE + (utilizationBps / OPTIMAL_UTIL) * SLOPE1;
  } else {
    const excessUtil = utilizationBps - OPTIMAL_UTIL;
    return BASE_RATE + SLOPE1 + (excessUtil / (10000 - OPTIMAL_UTIL)) * SLOPE2;
  }
}
```

### 12.4 vs Treasury Management Systems (Kyriba, GTreasury)

Enterprise treasury systems teach us:

```
1. Cash positioning: Know your available balance in real-time (not T+1)
   ? Credencia: treasury_snapshot materialized view

2. Forecast: Project liquidity 30/60/90 days out
   ? Credencia future: loan maturity schedule query

3. Counterparty risk: Track exposure per borrower
   ? Credencia: risk_metrics.max_loan_amount per borrower

4. Hedge positions: Protect against currency volatility
   ? Credencia: ALGO price risk � future ALGO/INR hedge if needed

5. Reporting: Daily, weekly, monthly treasury reports
   ? Credencia: admin dashboard + scheduled reports via jobs-worker
```

---

## Summary: Architecture Priority Order

```
Immediate (Phase 1 ? 2):
  ? Fix loan state machine (enforce transitions server-side)
  ? Add repayments table (track partial repayments)
  ? Add audit_log (every admin action)
  ? Add ledger_entries (double-entry for every money movement)
  ? Fix oracle hot wallet cap

Short-term (Phase 2 ? 3):
  ? LedgerService abstraction
  ? TreasuryService with capital state
  ? RepaymentService with fee splitting
  ? Nightly reconciliation cron
  ? Wallet separation (fee wallet, insurance wallet)
  ? Structured logging (pino)
  ? Secret management (Vault / AWS SSM)

Medium-term (Phase 3 ? 4):
  ? KYC API integration (Sandbox India)
  ? PoolService + NAV calculation
  ? Community pool smart contract
  ? LP deposit/withdrawal with share minting
  ? Capital source tagging on loans
  ? Dynamic interest rate model

Long-term (Phase 5�6):
  ? ML risk engine
  ? Auto-approval pipeline
  ? Cross-chain collateral
  ? On-chain governance
  ? Institutional API tier
```

---

*Document version: 1.0 � May 2026*
*Maintained by: Team Credencia Engineering*

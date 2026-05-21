import { useEffect, useState } from 'react';
import api from '@/lib/api';
import { truncAddr, relTime, fmtAlgo, fmtBpsPct } from '@/lib/format';
import { Reveal } from '@/components/ui/Reveal';
import { Users, AlertTriangle, Clock, CheckCircle, XCircle, RefreshCw } from 'lucide-react';
import { toast } from 'sonner';

interface ActiveLoan {
  id: string;
  amount_algo: number;
  tenure_days: number;
  interest_bps: number;
  status: string;
  created_at: string;
  purpose?: string;
}

interface UserOverview {
  wallet_address: string;
  business_name?: string;
  role: string;
  kyc_status: string;
  kyc_tier: number;
  user_since: string;
  total_loans: number;
  active_loan: ActiveLoan | null;
  days_remaining: number | null;
  due_date: string | null;
  is_overdue: boolean;
}

function DaysRemaining({ days, isOverdue }: { days: number | null; isOverdue: boolean }) {
  if (days === null) return <span className="text-muted-foreground text-xs">—</span>;

  if (isOverdue) {
    return (
      <span className="inline-flex items-center gap-1 text-xs font-medium text-destructive">
        <AlertTriangle size={12} />
        {Math.abs(days)}d overdue
      </span>
    );
  }

  const color =
    days <= 3  ? 'text-destructive' :
    days <= 7  ? 'text-warning' :
    days <= 14 ? 'text-info' : 'text-success';

  return (
    <span className={`inline-flex items-center gap-1 text-xs font-medium ${color}`}>
      <Clock size={12} />
      {days}d left
    </span>
  );
}

function KycBadge({ status }: { status: string }) {
  const cls =
    status === 'verified' ? 'status-verified' :
    status === 'pending'  ? 'status-pending'  :
    status === 'rejected' ? 'status-rejected' : 'status-unverified';
  return <span className={`status-pill ${cls}`}>{status}</span>;
}

function LoanBadge({ status }: { status: string }) {
  const cls =
    status === 'active'   ? 'status-active'   :
    status === 'approved' ? 'status-verified'  :
    status === 'pending'  ? 'status-pending'   :
    status === 'repaid'   ? 'status-repaid'    :
    status === 'defaulted'? 'status-rejected'  : 'status-unverified';
  return <span className={`status-pill ${cls}`}>{status}</span>;
}

export default function AdminUsers() {
  const [users, setUsers] = useState<UserOverview[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [filterKyc, setFilterKyc] = useState<string>('all');
  const [filterLoan, setFilterLoan] = useState<string>('all');

  const refresh = () => {
    setLoading(true);
    api.get('/api/loans/admin/users-overview')
      .then(r => setUsers(r.data.users ?? []))
      .catch(() => toast.error('Failed to load users'))
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    refresh();
    const id = setInterval(refresh, 30_000);
    return () => clearInterval(id);
  }, []);

  const filtered = users.filter(u => {
    const q = search.toLowerCase();
    const matchSearch =
      !q ||
      u.wallet_address.toLowerCase().includes(q) ||
      (u.business_name ?? '').toLowerCase().includes(q);

    const matchKyc = filterKyc === 'all' || u.kyc_status === filterKyc;
    const matchLoan =
      filterLoan === 'all' ||
      (filterLoan === 'active' && u.active_loan?.status === 'active') ||
      (filterLoan === 'overdue' && u.is_overdue) ||
      (filterLoan === 'none' && !u.active_loan);

    return matchSearch && matchKyc && matchLoan;
  });

  const overdueCount = users.filter(u => u.is_overdue).length;
  const activeCount  = users.filter(u => u.active_loan?.status === 'active').length;
  const verifiedCount = users.filter(u => u.kyc_status === 'verified').length;

  return (
    <div className="space-y-8">
      <Reveal>
        <header className="flex items-end justify-between flex-wrap gap-4">
          <div>
            <p className="eyebrow mb-3">Admin · Users</p>
            <h1 className="text-5xl tracking-tight">All <span className="italic font-light">users</span></h1>
            <p className="text-muted-foreground mt-2 text-sm">Platform user registry with loan health and repayment countdowns.</p>
          </div>
          <button onClick={refresh} className="pill-ghost gap-2" disabled={loading}>
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
            Refresh
          </button>
        </header>
      </Reveal>

      {/* Summary cards */}
      <Reveal>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          <div className="mc-card">
            <p className="eyebrow mb-2">Total Users</p>
            <p className="mono text-3xl">{users.length}</p>
          </div>
          <div className="mc-card">
            <p className="eyebrow mb-2">KYC Verified</p>
            <p className="mono text-3xl text-success">{verifiedCount}</p>
          </div>
          <div className="mc-card">
            <p className="eyebrow mb-2">Active Loans</p>
            <p className="mono text-3xl text-info">{activeCount}</p>
          </div>
          <div className="mc-card">
            <p className="eyebrow mb-2">Overdue</p>
            <p className={`mono text-3xl ${overdueCount > 0 ? 'text-destructive' : 'text-muted-foreground'}`}>
              {overdueCount}
            </p>
          </div>
        </div>
      </Reveal>

      <Reveal>
        <div className="mc-card-lg">
          {/* Filters */}
          <div className="flex flex-wrap gap-3 mb-6">
            <input
              value={search}
              onChange={e => setSearch(e.target.value)}
              placeholder="Search wallet or business…"
              className="flex-1 min-w-[200px] rounded-full border hairline bg-lifted px-5 py-2.5 text-sm focus:outline-none focus:border-ink"
            />
            <select
              value={filterKyc}
              onChange={e => setFilterKyc(e.target.value)}
              className="rounded-full border hairline bg-lifted px-4 py-2.5 text-sm focus:outline-none focus:border-ink"
            >
              <option value="all">All KYC</option>
              <option value="verified">Verified</option>
              <option value="pending">Pending</option>
              <option value="rejected">Rejected</option>
            </select>
            <select
              value={filterLoan}
              onChange={e => setFilterLoan(e.target.value)}
              className="rounded-full border hairline bg-lifted px-4 py-2.5 text-sm focus:outline-none focus:border-ink"
            >
              <option value="all">All loans</option>
              <option value="active">Active loan</option>
              <option value="overdue">Overdue</option>
              <option value="none">No loans</option>
            </select>
          </div>

          {loading ? (
            <div className="space-y-3 animate-pulse">
              {Array.from({ length: 5 }).map((_, i) => (
                <div key={i} className="h-12 rounded-[16px] bg-ghost" />
              ))}
            </div>
          ) : filtered.length === 0 ? (
            <div className="text-center py-16">
              <Users className="mx-auto mb-4 text-muted-foreground" size={32} />
              <p className="text-muted-foreground">No users match your filters.</p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="text-xs uppercase tracking-wider text-muted-foreground border-b hairline">
                  <tr>
                    <th className="text-left py-3 font-medium">Wallet</th>
                    <th className="text-left font-medium">Business</th>
                    <th className="text-left font-medium">Role</th>
                    <th className="text-left font-medium">KYC</th>
                    <th className="text-left font-medium">Loan</th>
                    <th className="text-left font-medium">Amount</th>
                    <th className="text-left font-medium">Tenure</th>
                    <th className="text-left font-medium">Due</th>
                    <th className="text-left font-medium">Loans</th>
                    <th className="text-left font-medium">Member since</th>
                  </tr>
                </thead>
                <tbody>
                  {filtered.map(u => (
                    <tr
                      key={u.wallet_address}
                      className={`border-b hairline last:border-0 ${u.is_overdue ? 'bg-destructive/5' : ''}`}
                    >
                      <td className="py-3.5 mono text-xs">{truncAddr(u.wallet_address, 8)}</td>
                      <td className="text-sm">{u.business_name ?? <span className="text-muted-foreground">—</span>}</td>
                      <td>
                        <span className="status-pill bg-canvas text-ink capitalize text-[10px]">{u.role}</span>
                      </td>
                      <td><KycBadge status={u.kyc_status} /></td>
                      <td>
                        {u.active_loan
                          ? <LoanBadge status={u.active_loan.status} />
                          : <span className="text-muted-foreground text-xs">—</span>
                        }
                      </td>
                      <td className="mono text-xs">
                        {u.active_loan ? `◎ ${fmtAlgo(u.active_loan.amount_algo)}` : '—'}
                      </td>
                      <td className="mono text-xs">
                        {u.active_loan ? `${u.active_loan.tenure_days}d` : '—'}
                      </td>
                      <td>
                        <DaysRemaining days={u.days_remaining} isOverdue={u.is_overdue} />
                      </td>
                      <td className="mono text-xs text-muted-foreground">{u.total_loans}</td>
                      <td className="text-muted-foreground text-xs">{relTime(u.user_since)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="mt-4 text-xs text-muted-foreground">
                {filtered.length} of {users.length} users
              </p>
            </div>
          )}
        </div>
      </Reveal>
    </div>
  );
}

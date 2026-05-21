const dotenv = require('dotenv');
dotenv.config();
const supabase = require('./api/src/supabase');

async function test() {
  try {
    const { data: allDeposits, error } = await supabase
      .from('deposits')
      .select('amount_algo, action, wallet_address');

    if (error) {
      console.error(error);
      return;
    }

    let totalDeposited = 0;
    let totalWithdrawn = 0;
    
    // Group by wallet
    const wallets = {};

    for (const d of allDeposits) {
      const amt = Number(d.amount_algo);
      if (d.action === 'deposit') {
        totalDeposited += amt;
        wallets[d.wallet_address] = (wallets[d.wallet_address] || 0) + amt;
      } else {
        totalWithdrawn += amt;
        wallets[d.wallet_address] = (wallets[d.wallet_address] || 0) - amt;
      }
    }

    const netLiquidity = totalDeposited - totalWithdrawn;
    
    console.log('--- System Pool DB Balance Summary ---');
    console.log(`Total Deposited:  ${totalDeposited} µALGO (${totalDeposited / 1_000_000} ALGO)`);
    console.log(`Total Withdrawn:  ${totalWithdrawn} µALGO (${totalWithdrawn / 1_000_000} ALGO)`);
    console.log(`Net DB Liquidity: ${netLiquidity} µALGO (${netLiquidity / 1_000_000} ALGO)`);
    console.log('\nNet Positions by Wallet:');
    console.log(JSON.stringify(wallets, null, 2));

  } catch (err) {
    console.error(err);
  }
}

test();

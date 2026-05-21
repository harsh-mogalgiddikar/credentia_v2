const algosdk = require('algosdk');
const dotenv = require('dotenv');
dotenv.config();

const indexerServer = process.env.INDEXER_SERVER || 'https://testnet-idx.algonode.cloud';
const indexerPort = process.env.INDEXER_PORT || '443';
const indexerToken = process.env.INDEXER_TOKEN || '';

const indexerClient = new algosdk.Indexer(indexerToken, indexerServer, indexerPort);

async function checkTransactions() {
  const platform = 'CFZRI425PCKOE7PN3ICOQLFHXQMB2FLM45BYLEHXVLFHIQCU2NDCFKIHM4';
  try {
    console.log('Fetching ALL transactions for platform wallet to audit on-chain flows...');
    let transactions = [];
    let nextToken = '';
    while (true) {
      let query = indexerClient.lookupAccountTransactions(platform).limit(100);
      if (nextToken) query = query.nextToken(nextToken);
      const response = await query.do();
      if (!response.transactions || response.transactions.length === 0) break;
      transactions = transactions.concat(response.transactions);
      nextToken = response.nextToken;
      if (!nextToken) break;
    }
    
    // Reverse to chronological
    transactions.reverse();
    
    console.log(`Total on-chain transactions found: ${transactions.length}`);
    
    let cumulative = 0; // microALGOs
    let totalDeposits = 0;
    let totalWithdrawals = 0;
    let totalRepayments = 0;
    let totalLoansOut = 0;
    let otherInflows = 0;
    let otherOutflows = 0;
    let totalFees = 0;
    
    const parsed = transactions.map((tx, idx) => {
      const type = tx.txType;
      const sender = tx.sender;
      const txId = tx.id;
      const round = tx.confirmedRound;
      const fee = Number(tx.fee || 0);
      
      let amount = 0;
      let receiver = '';
      if (type === 'pay' && tx.paymentTransaction) {
        amount = Number(tx.paymentTransaction.amount || 0);
        receiver = tx.paymentTransaction.receiver;
      }
      
      let note = '';
      if (tx.note) {
        note = Buffer.from(tx.note).toString('utf8');
      }
      
      let flow = 0;
      let category = 'other';
      
      if (sender === platform) {
        // Outgoing
        flow = -(amount + fee);
        totalFees += fee;
        
        if (note.startsWith('withdraw:')) {
          category = 'withdraw';
          totalWithdrawals += amount;
        } else if (note.startsWith('Credencia loan')) {
          category = 'loan_disbursement';
          totalLoansOut += amount;
        } else {
          category = 'other_outgoing';
          otherOutflows += amount;
        }
      } else if (receiver === platform) {
        // Incoming
        flow = amount;
        if (note.startsWith('deposit:')) {
          category = 'deposit';
          totalDeposits += amount;
        } else if (note.startsWith('repay:')) {
          category = 'repayment';
          totalRepayments += amount;
        } else {
          category = 'other_incoming';
          otherInflows += amount;
        }
      } else {
        // Inner transaction or fee only
        flow = -fee;
        totalFees += fee;
        category = 'fee_only';
      }
      
      cumulative += flow;
      
      return {
        idx: idx + 1,
        round,
        txId,
        type,
        sender,
        receiver,
        amount,
        fee,
        note,
        flow,
        category,
        cumulative
      };
    });

    console.log('\n=== ON-CHAIN AUDIT REPORT SUMMARY ===');
    console.log(`Initial Seeding / Other Inflows:     ${(otherInflows / 1_000_000).toFixed(6)} ALGO`);
    console.log(`Total Platform Deposits (Users):     ${(totalDeposits / 1_000_000).toFixed(6)} ALGO`);
    console.log(`Total Platform Repayments (Users):   ${(totalRepayments / 1_000_000).toFixed(6)} ALGO`);
    console.log(`Total Platform Withdrawals (Users):  ${(totalWithdrawals / 1_000_000).toFixed(6)} ALGO`);
    console.log(`Total Platform Loan Disbursements:   ${(totalLoansOut / 1_000_000).toFixed(6)} ALGO`);
    console.log(`Other Outflows:                      ${(otherOutflows / 1_000_000).toFixed(6)} ALGO`);
    console.log(`Total Network Fees Paid:             ${(totalFees / 1_000_000).toFixed(6)} ALGO`);
    console.log(`-----------------------------------------------`);
    console.log(`Calculated On-Chain Balance:        ${(cumulative / 1_000_000).toFixed(6)} ALGO`);
    
    console.log('\n--- LATEST 10 TRANSACTION DETAILS ---');
    parsed.slice(-10).forEach(tx => {
      console.log(`[#${tx.idx}] Rd: ${tx.round} | ID: ${tx.txId} | Type: ${tx.type} | Sender: ${tx.sender.substring(0,8)}... | Recv: ${tx.receiver.substring(0,8)}... | Flow: ${(tx.flow / 1_000_000).toFixed(6)} ALGO | Fee: ${tx.fee} uA | Note: "${tx.note}" | Cum: ${(tx.cumulative / 1_000_000).toFixed(6)} ALGO`);
    });
    
  } catch (err) {
    console.error(err);
  }
}
checkTransactions();

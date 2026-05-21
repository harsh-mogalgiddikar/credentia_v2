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
    console.log('Fetching ALL indexer transactions for platform wallet:', platform);
    
    let transactions = [];
    let nextToken = '';
    let page = 1;
    
    while (true) {
      console.log(`Fetching page ${page}...`);
      let query = indexerClient.lookupAccountTransactions(platform).limit(100);
      if (nextToken) {
        query = query.nextToken(nextToken);
      }
      
      const response = await query.do();
      if (!response.transactions || response.transactions.length === 0) {
        break;
      }
      
      transactions = transactions.concat(response.transactions);
      nextToken = response.nextToken;
      if (!nextToken) {
        break;
      }
      page++;
    }
    
    console.log(`Total transactions fetched: ${transactions.length}`);
    
    let cumulative = 0; // microALGOs
    let totalDepositedOnChain = 0;
    let totalWithdrawnOnChain = 0;
    let otherIncoming = 0;
    let otherOutgoing = 0;
    let totalFees = 0;

    const parsed = transactions.map(tx => {
      const type = tx['tx-type'] || tx['txType'];
      const sender = tx['sender'];
      const txId = tx['id'];
      const round = tx['confirmed-round'] || tx['confirmedRound'];
      let amount = 0;
      let receiver = '';
      
      if (type === 'pay') {
        const pay = tx['payment-transaction'] || tx['paymentTransaction'];
        if (pay) {
          amount = Number(pay.amount || 0);
          receiver = pay.receiver;
        }
      }
      
      const fee = Number(tx.fee || 0);
      
      let note = '';
      if (tx.note) {
        const buf = Buffer.from(tx.note);
        note = buf.toString('utf8');
      }

      let flow = 0;
      if (sender === platform) {
        flow = -(amount + fee);
        totalFees += fee;
        if (note.startsWith('withdraw:')) {
          totalWithdrawnOnChain += amount;
        } else {
          otherOutgoing += amount;
        }
      } else if (receiver === platform) {
        flow = amount;
        if (note.startsWith('deposit:')) {
          totalDepositedOnChain += amount;
        } else {
          otherIncoming += amount;
        }
      }
      
      return {
        round,
        txId,
        type,
        sender,
        receiver,
        amount,
        fee,
        note,
        flow
      };
    });

    parsed.reverse(); // Chronological

    console.log('\n--- Historical Highlights ---');
    console.log(`Initial/Seed Funding (Not matching deposit: note): ${(otherIncoming / 1_000_000).toFixed(6)} ALGO`);
    console.log(`Total Deposited On-Chain (deposit: note):       ${(totalDepositedOnChain / 1_000_000).toFixed(6)} ALGO`);
    console.log(`Total Withdrawn On-Chain (withdraw: note):      ${(totalWithdrawnOnChain / 1_000_000).toFixed(6)} ALGO`);
    console.log(`Total Other Outgoing / Loans (on-chain):        ${(otherOutgoing / 1_000_000).toFixed(6)} ALGO`);
    console.log(`Total Transaction Fees paid by Platform:        ${(totalFees / 1_000_000).toFixed(6)} ALGO`);

    // Let's print the latest 5 transactions chronologically
    console.log('\n--- Latest 5 Chronological Transactions ---');
    const latest5 = parsed.slice(-5);
    latest5.forEach((tx, idx) => {
      const actualIdx = parsed.length - 5 + idx + 1;
      console.log(`[#${actualIdx}] Rd: ${tx.round} | ID: ${tx.txId} | Sender: ${tx.sender.substring(0, 8)}... | Recv: ${tx.receiver.substring(0, 8)}... | Flow: ${(tx.flow / 1_000_000).toFixed(6)} ALGO | Note: "${tx.note}"`);
    });

    parsed.forEach(tx => {
      cumulative += tx.flow;
    });

    console.log(`\nFinal Cumulative Calculated Balance: ${(cumulative / 1_000_000).toFixed(6)} ALGO`);

  } catch (err) {
    console.error('Indexer error:', err);
  }
}

checkTransactions();

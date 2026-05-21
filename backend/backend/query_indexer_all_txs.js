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
    console.log('Fetching indexer transactions for platform wallet:', platform);
    const response = await indexerClient.lookupAccountTransactions(platform).do();
    
    console.log(`Total transactions fetched: ${response.transactions.length}`);
    let cumulative = 0; // microALGOs
    
    const parsed = response.transactions.map(tx => {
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
        // Buffer or array of numbers
        const buf = Buffer.from(tx.note);
        note = buf.toString('utf8');
      }

      // Calculate net flow into the platform wallet
      let flow = 0;
      if (sender === platform) {
        flow = -(amount + fee);
      } else if (receiver === platform) {
        flow = amount;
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

    // Reverse chronological to chronological order to calculate cumulative
    parsed.reverse();

    console.log('\n--- Chronological Transaction Log (Platform Wallet) ---');
    parsed.forEach((tx, idx) => {
      cumulative += tx.flow;
      console.log(`[#${idx+1}] Rd: ${tx.round} | ID: ${tx.txId} | Sender: ${tx.sender.substring(0, 8)}... | Recv: ${tx.receiver.substring(0, 8)}... | Flow: ${(tx.flow / 1_000_000).toFixed(6)} ALGO | Note: "${tx.note}" | Cum: ${(cumulative / 1_000_000).toFixed(6)} ALGO`);
    });

    console.log(`\nFinal Cumulative Balance from parsed txs: ${(cumulative / 1_000_000).toFixed(6)} ALGO`);
  } catch (err) {
    console.error('Indexer error:', err);
  }
}

checkTransactions();

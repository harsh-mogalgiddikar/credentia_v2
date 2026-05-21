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
    console.log('Fetching ALL transactions...');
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
    
    console.log('--- FIRST 15 CHRONOLOGICAL TRANSACTIONS ---');
    for (let i = 0; i < 15 && i < transactions.length; i++) {
      const tx = transactions[i];
      const type = tx['tx-type'];
      const sender = tx['sender'];
      let amount = 0;
      let receiver = '';
      if (type === 'pay' && tx['payment-transaction']) {
        amount = tx['payment-transaction'].amount;
        receiver = tx['payment-transaction'].receiver;
      }
      let note = '';
      if (tx.note) note = Buffer.from(tx.note).toString('utf8');
      
      console.log(`[#${i+1}] Rd: ${tx['confirmed-round']} | ID: ${tx.id} | Type: ${type} | Sender: ${sender.substring(0,8)}... | Recv: ${receiver.substring(0,8)}... | Amt: ${(amount/1_000_000).toFixed(6)} ALGO | Fee: ${tx.fee} | Note: "${note}"`);
    }
  } catch (err) {
    console.error(err);
  }
}
checkTransactions();

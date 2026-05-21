const algosdk = require('algosdk');
const dotenv = require('dotenv');
dotenv.config();

const indexerServer = process.env.INDEXER_SERVER || 'https://testnet-idx.algonode.cloud';
const indexerPort = process.env.INDEXER_PORT || '443';
const indexerToken = process.env.INDEXER_TOKEN || '';

const indexerClient = new algosdk.Indexer(indexerToken, indexerServer, indexerPort);

async function test() {
  const platform = 'CFZRI425PCKOE7PN3ICOQLFHXQMB2FLM45BYLEHXVLFHIQCU2NDCFKIHM4';
  const response = await indexerClient.lookupAccountTransactions(platform).limit(10).do();
  console.log('Keys of response:', Object.keys(response));
  console.log('nextToken property:', response.nextToken);
  console.log('next-token property:', response['next-token']);
  console.log('current-round property:', response['current-round']);
}
test();

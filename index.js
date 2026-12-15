import express from 'express';
import cors from 'cors';
import 'dotenv/config';
import { MongoClient, ServerApiVersion } from 'mongodb';

const app = express();
const port = process.env.PORT || 5001;

app.use(express.json());
app.use(cors());

const dbUser = process.env.DB_USER;
const dbPass = encodeURIComponent(process.env.DB_PASS);
const uri = `mongodb+srv://${dbUser}:${dbPass}@cluster0.k4uzpdp.mongodb.net/pizzaHub?retryWrites=true&w=majority`;

const client = new MongoClient(uri, {
  serverApi: {
    version: ServerApiVersion.v1,
    strict: true,
    deprecationErrors: true,
  },
});

let db;

async function connectDB() {
  try {
    await client.connect();
    db = client.db('pizzaHub');
    console.log('MongoDB connected successfully');
  } catch (err) {
    console.error('MongoDB connection error:', err.message);
  }
}

connectDB();

app.get('/', (req, res) => {
  res.json({
    status: 'ok',
    message: 'pizzaHub backend is running',
    dbConnected: Boolean(db),
  });
});

app.listen(port, () => {
  console.log(`Server listening on http://localhost:${port}`);
});
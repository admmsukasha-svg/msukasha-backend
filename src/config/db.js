const mongoose = require('mongoose');
const { resolveMongoUri } = require('./database');

// Cache the connection across serverless invocations.
const cached = global._msukashaMongo || (global._msukashaMongo = { conn: null, promise: null });

module.exports = async function connectDB() {
  if (cached.conn && mongoose.connection.readyState === 1) return cached.conn;
  const uri = resolveMongoUri();

  if (!cached.promise) {
    mongoose.set('strictQuery', true);
    cached.promise = mongoose.connect(uri, {
      bufferCommands: false,
      serverSelectionTimeoutMS: 8000,
      maxPoolSize: 5
    });
  }
  try {
    cached.conn = await cached.promise;
  } catch (err) {
    cached.promise = null;
    throw err;
  }
  return cached.conn;
};

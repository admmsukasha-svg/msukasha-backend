function resolveMongoUri(env = process.env) {
  const uri = env.MONGODB_URI_MONGODB_URI || env.MONGODB_URI;
  if (typeof uri !== 'string' || !uri.trim()) {
    throw new Error('MONGODB_URI_MONGODB_URI or MONGODB_URI is not set.');
  }
  return uri.trim();
}

module.exports = { resolveMongoUri };

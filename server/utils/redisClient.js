/**
 * Redis Client with Automatic Reconnection
 * Handles connection, reconnection, and graceful fallback
 */

const redis = require('redis');
require('dotenv').config({ path: require('path').join(__dirname, '../.env') });

// Get Redis URL from environment or use default
const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6379';

let client = null;
let isConnected = false;

/**
 * Create and configure Redis client
 */
function createRedisClient() {
  try {
    client = redis.createClient({
      url: REDIS_URL,
      socket: {
        reconnectStrategy: (retries) => {
          if (retries > 10) {
            console.log('Optional Redis cache: reconnect limit reached');
            return false; // Stop reconnecting
          }
          // Capped linear delay, with the existing finite retry limit.
          return Math.min(retries * 100, 3000);
        },
        connectTimeout: 5000,
      },
    });

    // Connection event handlers
    client.on('connect', () => {
      console.log('🔄 Redis: Connecting...');
    });

    client.on('ready', () => {
      isConnected = true;
      console.log('⚡ Redis Connected');
    });

    client.on('error', (err) => {
      isConnected = false;
      console.error('Optional Redis cache: connection error');
    });

    client.on('end', () => {
      isConnected = false;
      console.log('⚠️  Redis: Connection ended');
    });

    client.on('reconnecting', () => {
      isConnected = false;
      console.log('🔄 Redis: Reconnecting...');
    });

    // Connect to Redis
    client.connect().catch(() => {
      console.error('Optional Redis cache: initial connection failed');
      isConnected = false;
    });

    return client;
  } catch (error) {
    console.error('Optional Redis cache: client initialization failed');
    isConnected = false;
    return null;
  }
}

/**
 * Get Redis client instance
 * @returns {redis.RedisClient|null}
 */
function getClient() {
  if (!client) {
    client = createRedisClient();
  }
  return client;
}

/**
 * Check if Redis is connected
 * @returns {boolean}
 */
function isRedisConnected() {
  return isConnected && client && client.isReady;
}

/**
 * Gracefully close Redis connection
 */
async function closeConnection() {
  if (client && isConnected) {
    try {
      await client.quit();
      console.log('✅ Redis: Connection closed gracefully');
    } catch (error) {
      console.error('Optional Redis cache: close failed');
    }
  }
}

// The main server explicitly initializes this optional cache after HTTP bind.
// Importing routes must not start network activity.

module.exports = {
  getClient,
  isRedisConnected,
  closeConnection,
};


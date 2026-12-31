'use strict';

/**
 * STRIX Store API
 * Node.js 18+ / Express / MongoDB Atlas
 *
 * IMPORTANT:
 * - Never place credentials in this file. Configure them in Render Environment.
 * - Admin routes require a JWT with role=admin.
 * - Payment confirmation depends on your Google Apps Script returning { ok: true }.
 */

require('dotenv').config();

const express = require('express');
const cors = require('cors');
const mongoose = require('mongoose');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const crypto = require('crypto');
const { OAuth2Client } = require('google-auth-library');
const { buildEmail } = require('./emailTemplates');
const webpush = require('web-push');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

const PORT = Number(process.env.PORT || 3000);
const MONGODB_URI = process.env.MONGODB_URI;
const JWT_SECRET = process.env.JWT_SECRET;
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '7d';
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '';
const GOOGLE_CLIENT = GOOGLE_CLIENT_ID ? new OAuth2Client(GOOGLE_CLIENT_ID) : null;
const PAGO_MOVIL_SCRIPT_URL = process.env.PAGO_MOVIL_SCRIPT_URL || '';
const RESEND_API_KEY = process.env.RESEND_API_KEY || '';
const EMAIL_FROM = process.env.EMAIL_FROM || '';
const EMAIL_LOGO_URL = process.env.EMAIL_LOGO_URL || '';
const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || '';
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || '';
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || 'https://strixstore.com';
const PUSH_READY = Boolean(VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY);
if (PUSH_READY) webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
const FRONTEND_ORIGINS = (process.env.FRONTEND_ORIGINS || 'http://localhost:3000,http://127.0.0.1:3000,http://localhost:5500,http://127.0.0.1:5500')
  .split(',').map(v => v.trim()).filter(Boolean);
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const DEFAULT_POINTS_PER_100_BS = Math.max(0, Number(process.env.DEFAULT_POINTS_PER_100_BS || 1));

if (!MONGODB_URI) throw new Error('Falta MONGODB_URI en las variables de entorno.');
if (!JWT_SECRET || JWT_SECRET.length < 32) throw new Error('Configura JWT_SECRET con al menos 32 caracteres aleatorios.');

app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
app.use(cors({
  origin(origin, callback) {
    if (!origin || FRONTEND_ORIGINS.includes(origin)) return callback(null, true);
    return callback(new Error('Origen no autorizado por CORS.'));
  },
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Chat-Token'],
  credentials: false,
  maxAge: 86400
}));
app.use(express.json({ limit: '8mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));

const generalLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 400, standardHeaders: 'draft-8', legacyHeaders: false });
const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: 'draft-8', legacyHeaders: false, message: { success: false, message: 'Demasiados intentos. Prueba de nuevo más tarde.' } });
const verifyLimiter = rateLimit({ windowMs: 60 * 1000, limit: 15, standardHeaders: 'draft-8', legacyHeaders: false });
const tournamentVerifyLimiter = rateLimit({ windowMs: 10 * 60 * 1000, limit: 100, standardHeaders: 'draft-8', legacyHeaders: false });
const tournamentSignupLimiter = rateLimit({ windowMs: 10 * 60 * 1000, limit: 100, standardHeaders: 'draft-8', legacyHeaders: false });
const paymentLimiter = rateLimit({ windowMs: 10 * 60 * 1000, limit: 10, standardHeaders: 'draft-8', legacyHeaders: false });
const paymentVerifyLimiter = rateLimit({ windowMs: 10 * 60 * 1000, limit: 30, standardHeaders: 'draft-8', legacyHeaders: false, message: { ok: false, success: false, retryable: true, mensaje: 'Estamos verificando tu pago. Continúa esperando.' } });
const manualReviewLimiter = rateLimit({ windowMs: 10 * 60 * 1000, limit: 5, standardHeaders: 'draft-8', legacyHeaders: false, message: { success: false, error: 'Ya recibimos demasiadas solicitudes. Contacta con soporte si necesitas ayuda.' } });
const visitorPingLimiter = rateLimit({windowMs:60000,limit:30,standardHeaders:'draft-8',legacyHeaders:false,message:{success:false,error:'Demasiadas señales de actividad.'}});
app.use('/api', generalLimiter);

mongoose.set('strictQuery', true);

// -----------------------------------------------------------------------------
// MODELOS. Los nombres compatibles con el backend anterior se conservan.
// -----------------------------------------------------------------------------

const blockedIpSchema = new mongoose.Schema({
  ip: { type: String, unique: true, required: true, trim: true },
  reason: { type: String, default: 'Bloqueado por administrador', maxlength: 300 },
  createdAt: { type: Date, default: Date.now }
});
const BlockedIp = mongoose.models.BlockedIp || mongoose.model('BlockedIp', blockedIpSchema);

// Sesiones de presencia efímeras. MongoDB TTL las elimina tras 120 s sin heartbeat.
const visitorSessionSchema = new mongoose.Schema({
  sessionId:{type:String,unique:true,required:true,maxlength:80},
  ip:{type:String,required:true,maxlength:64},
  path:{type:String,default:'/',maxlength:180},
  title:{type:String,default:'STRIX Store',maxlength:100},
  device:{type:String,default:'PC',enum:['PC','Móvil','Tablet']},
  startedAt:{type:Date,default:Date.now},
  lastSeen:{type:Date,default:Date.now,expires:120}
});
const VisitorSession=mongoose.models.VisitorSession||mongoose.model('VisitorSession',visitorSessionSchema);

const cacheSchema = new mongoose.Schema({
  uid: { type: String, unique: true, required: true, index: true },
  nombre: { type: String, default: '' },
  valid: { type: Boolean, default: true },
  createdAt: { type: Date, default: Date.now }
});
const CacheModel = mongoose.models.uids_cache || mongoose.model('uids_cache', cacheSchema);

const redeemCodeSchema = new mongoose.Schema({
  code: { type: String, unique: true, uppercase: true, required: true, trim: true },
  game: { type: String, required: true },
  packageType: { type: String, required: true },
  used: { type: Boolean, default: false },
  usedByUid: { type: String, default: null },
  usedByName: { type: String, default: null },
  usedByEmail: { type: String, default: null },
  createdAt: { type: Date, default: Date.now }
});
const RedeemCode = mongoose.models.RedeemCode || mongoose.model('RedeemCode', redeemCodeSchema);

const redeemCooldownSchema = new mongoose.Schema({
  uid: { type: String, unique: true, required: true },
  lastRedeemTime: { type: Date, required: true }
});
const RedeemCooldown = mongoose.models.RedeemCooldown || mongoose.model('RedeemCooldown', redeemCooldownSchema);

const userAuthSchema = new mongoose.Schema({
  nombre: { type: String, required: true, trim: true, maxlength: 100 },
  email: { type: String, unique: true, required: true, lowercase: true, trim: true, index: true },
  // password se conserva únicamente para migrar los usuarios antiguos. Nunca se vuelve a guardar en texto plano.
  password: { type: String, select: false },
  passwordHash: { type: String, select: false },
  telefono: { type: String, default: '' },
  googleId: { type: String, default: '' },
  foto: { type: String, default: '' },
  role: { type: String, enum: ['user', 'admin'], default: 'user' },
  active: { type: Boolean, default: true },
  totalCompras: { type: Number, default: 0 },
  points: { type: Number, default: 0, min: 0 },
  favoriteProductIds: { type: [String], default: [] },
  tokenVersion: { type: Number, default: 0 },
  preferences: { pushOrderUpdates: { type: Boolean, default: true } },
  createdAt: { type: Date, default: Date.now }
}, { minimize: false });
const UserAuth = mongoose.models.UserAuth || mongoose.model('UserAuth', userAuthSchema);

const miniCreatorSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'UserAuth', required: true, unique: true, index: true },
  nombre: { type: String, default: '' }, email: { type: String, required: true, lowercase: true, trim: true },
  requestedCode: { type: String, required: true, uppercase: true, trim: true },
  code: { type: String, default: null, uppercase: true, trim: true, unique: true, sparse: true },
  status: { type: String, enum: ['pending','active','rejected','removed'], default: 'pending', index: true },
  createdAt: { type: Date, default: Date.now }, approvedAt: { type: Date, default: null }, removedAt: { type: Date, default: null }, updatedAt: { type: Date, default: Date.now }
}, { minimize: false });
const MiniCreator = mongoose.models.MiniCreator || mongoose.model('MiniCreator', miniCreatorSchema);

const miniCreatorCapacitySchema = new mongoose.Schema({ _id: { type: String, default: 'global' }, activeCount: { type: Number, default: 0, min: 0 } }, { collection: 'mini_creator_capacity' });
const MiniCreatorCapacity = mongoose.models.MiniCreatorCapacity || mongoose.model('MiniCreatorCapacity', miniCreatorCapacitySchema);
 
// Torneos STRIX: un documento por edición, con inscripciones y resultados persistidos.
const tournamentSchema = new mongoose.Schema({
  title: { type: String, default: 'Torneo STRIX', trim: true, maxlength: 120 },
  description: { type: String, default: '', maxlength: 3000 },
  game: { type: String, default: 'Free Fire' },
  format: { type: String, enum: ['BR'], default: 'BR' },
  mode: { type: String, enum: ['Solo', 'Dúo', 'Escuadra'], default: 'Solo' },
  maxPlayers: { type: Number, default: 50, min: 1, max: 500 },
  participantCount: { type: Number, default: 0, min: 0 },
  status: { type: String, enum: ['draft','open','closed','live','finished'], default: 'draft', index: true },
  published: { type: Boolean, default: false, index: true },
  freeEntry: { type: Boolean, default: true },
  startsAt: { type: Date, default: null },
  rules: { type: String, default: '', maxlength: 5000 },
  roomId: { type: String, default: '', maxlength: 40 },
  roomPassword: { type: String, default: '', maxlength: 40 },
  showRoom: { type: Boolean, default: false },
  winnerUid: { type: String, default: '', maxlength: 20 },
  winnerName: { type: String, default: '', maxlength: 100 },
  winners: [{ place: { type: Number, min: 1, max: 3 }, name: { type: String, maxlength: 100 }, uid: { type: String, maxlength: 20 }, prize: { type: String, maxlength: 120 } }],
  booyahImage: { type: String, default: '' },
  participants: [{
    uid: { type: String, required: true },
    playerName: { type: String, default: '' },
    registeredAt: { type: Date, default: Date.now }
  }],
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now }
}, { minimize: false });
const Tournament = mongoose.models.Tournament || mongoose.model('Tournament', tournamentSchema);




const orderSchema = new mongoose.Schema({
  orderId: { type: String, unique: true, required: true, index: true },
  referralCode: { type: String, default: '', uppercase: true, trim: true, index: true },
  referralCreatorId: { type: mongoose.Schema.Types.ObjectId, ref: 'MiniCreator', default: null, index: true },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'UserAuth', default: null, index: true },
  identifier: { type: String, default: '', lowercase: true, trim: true, index: true },
  email: { type: String, default: '', lowercase: true, trim: true },
  phone: { type: String, default: '' },
  productId: { type: String, default: '' },
  productName: { type: String, default: '' },
  category: { type: String, default: '' },
  uidFreeFire: { type: String, default: '' },
  playerName: { type: String, default: '' },
  packageType: { type: String, default: '' },
  packageId: { type: String, default: '' },
  stockDeducted: { type: Boolean, default: false },
  quantity: { type: Number, default: 1, min: 1, max: 99 },
  amountBs: { type: Number, default: 0, min: 0 },
  discountBs: { type: Number, default: 0, min: 0 },
  couponCode: { type: String, default: '' },
  reference: { type: String, default: '', index: true },
  receiptImage: { type: String, default: '' },
  paymentVerified: { type: Boolean, default: false },
  manualReview: { type: Boolean, default: false, index: true },
  manualReviewReason: { type: String, default: '' },
  paymentVerificationStatus: { type: String, enum: ['not_checked', 'verified', 'manual_review', 'manual_verified'], default: 'not_checked' },
  isTest: { type: Boolean, default: false, index: true },
  paymentVerification: { type: mongoose.Schema.Types.Mixed, default: null },
  paymentMethod: { type: String, default: 'Pago Móvil' },
  status: { type: String, enum: ['Pendiente', 'Completado', 'Cancelado'], default: 'Pendiente', index: true },
  pushAccessTokenHash: { type: String, default: '', select: false },
  pushAccessTokenExpiresAt: { type: Date, default: null, select: false },
  pointsAwarded: { type: Boolean, default: false },
  reviewEmailDelivery: {
    status: { type: String, default: 'not_sent' },
    lastAttemptAt: { type: Date, default: null },
    sentAt: { type: Date, default: null },
    lastError: { type: String, default: '' }
  },
  emailDelivery: {
    status: { type: String, default: 'not_sent' },
    sentAt: { type: Date, default: null },
    lastError: { type: String, default: '' }
  },
  ipAddress: { type: String, default: '' },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now }
}, { minimize: false });
const Order = mongoose.models.Order || mongoose.model('Order', orderSchema);

const pushSubscriptionSchema = new mongoose.Schema({
  endpoint: { type: String, required: true },
  keys: { p256dh: { type: String, required: true }, auth: { type: String, required: true } },
  audience: { type: String, enum: ['admin', 'customer'], default: 'admin', index: true },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'UserAuth', default: null, index: true },
  orderIds: { type: [String], default: [] },
  userAgent: { type: String, default: '' },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now }
}, { minimize: false });
pushSubscriptionSchema.index({ endpoint: 1, audience: 1, userId: 1 }, { unique: true, name: 'endpoint_audience_user_unique' });
const PushSubscription = mongoose.models.PushSubscription || mongoose.model('PushSubscription', pushSubscriptionSchema);

const verificationLogSchema = new mongoose.Schema({
  ip: String,
  uid: String,
  success: Boolean,
  playerName: String,
  error: String,
  createdAt: { type: Date, default: Date.now, index: true }
});
const VerificationLog = mongoose.models.VerificationLog || mongoose.model('VerificationLog', verificationLogSchema);

const supportChatSchema = new mongoose.Schema({
  chatNumber: Number,
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'UserAuth', default: null },
  userName: { type: String, default: 'Cliente Anónimo' },
  userEmail: { type: String, default: '', lowercase: true },
  accessTokenHash: { type: String, default: '' },
  messages: [{
    sender: String,
    text: { type: String, default: '', maxlength: 4000 },
    image: { type: String, default: '' },
    quotedSender: String,
    quotedText: String,
    status: { type: String, default: 'sent' },
    reaction: String,
    timestamp: { type: Date, default: Date.now }
  }],
  lastActivity: { type: Date, default: Date.now, index: true },
  createdAt: { type: Date, default: Date.now }
});
const SupportChat = mongoose.models.SupportChat || mongoose.model('SupportChat', supportChatSchema);

const gameStatusSchema = new mongoose.Schema({
  gameId: { type: String, unique: true, required: true },
  name: { type: String, required: true },
  maintenance: { type: Boolean, default: false },
  updatedAt: { type: Date, default: Date.now }
});
const GameStatus = mongoose.models.GameStatus || mongoose.model('GameStatus', gameStatusSchema);

const paymentReferenceSchema = new mongoose.Schema({
  reference: { type: String, unique: true, required: true, index: true },
  amountBs: Number,
  orderId: String,
  phone: String,
  verifiedAt: { type: Date, default: Date.now },
  providerResponse: mongoose.Schema.Types.Mixed,
  deletedFromAdminAt: { type: Date, default: null },
  deletedFromAdminBy: { type: String, default: '' }
});
const PaymentReference = mongoose.models.PaymentReference || mongoose.model('PaymentReference', paymentReferenceSchema);

const couponSchema = new mongoose.Schema({
  code: { type: String, unique: true, uppercase: true, required: true, trim: true },
  discountPercent: { type: Number, required: true, min: 1, max: 100 },
  active: { type: Boolean, default: true },
  usageLimit: { type: Number, default: 0 }, // 0 = ilimitado
  usedCount: { type: Number, default: 0 },
  startsAt: Date,
  expiresAt: Date,
  productIds: { type: [String], default: [] },
  createdAt: { type: Date, default: Date.now }
});
const Coupon = mongoose.models.Coupon || mongoose.model('Coupon', couponSchema);

const productSchema = new mongoose.Schema({
  productId: { type: String, unique: true, required: true, trim: true },
  name: { type: String, required: true, trim: true },
  description: { type: String, default: '' },
  category: { type: String, default: 'games' },
  image: { type: String, default: '' },
  coverImage: { type: String, default: '' },
  rating: { type: String, default: '5.0' },
  sales: { type: String, default: '' },
  popular: { type: Boolean, default: false },
  active: { type: Boolean, default: true },
  maintenance: { type: Boolean, default: false },
  maintenanceMessage: { type: String, default: 'Estamos realizando tareas de mantenimiento. Volveremos pronto.', maxlength: 500 },
  pointsPerPurchase: { type: Number, default: 1, min: 0, validate: Number.isInteger },
  showStock: { type: Boolean, default: true },
  soldOut: { type: Boolean, default: false },
  packages: [{
    stock: { type: Number, default: -1, min: -1, validate: Number.isInteger },
    soldOut: { type: Boolean, default: false },
    packageId: String,
    image: { type: String, default: '' },
    name: String,
    description: String,
    priceBs: { type: Number, min: 0 },
    pointsPerPurchase: { type: Number, default: 1, min: 0, validate: Number.isInteger },
    active: { type: Boolean, default: true }
  }],
  updatedAt: { type: Date, default: Date.now },
  createdAt: { type: Date, default: Date.now }
});
const Product = mongoose.models.Product || mongoose.model('Product', productSchema);

const DEFAULT_COC_PACKAGES = [
  ['coc-1','80 gemas',1700,'gemas1.png'],
  ['coc-2','500 gemas',3950,'gemas2.png'],
  ['coc-3','1.200 gemas',6800,'gemas3.avif'],
  ['coc-4','2.500 gemas',12990,'gemas4.avif'],
  ['coc-5','6.500 gemas',30000,'gemas5.avif'],
  ['coc-6','14.000 gemas',56500,'gemas6.avif'],
  ['coc-7','Pase de Oro',6850,'pasedeoro.webp']
].map(([packageId,name,priceBs,file])=>({packageId,name,description:name,priceBs,image:'images/packages/clash-of-clans/'+file,active:true,stock:-1}));

const DEFAULT_ROBLOX_PACKAGES = [
  { packageId: 'rbx-50', name: '50 Robux', description: '50 Robux', priceBs: 770, active: true },
  { packageId: 'rbx-100', name: '100 Robux', description: '100 Robux', priceBs: 1390, active: true },
  { packageId: 'rbx-275', name: '275 Robux', description: '275 Robux', priceBs: 3250, active: true },
  { packageId: 'rbx-300', name: '300 Robux', description: '300 Robux', priceBs: 4200, active: true },
  { packageId: 'rbx-500', name: '500 Robux', description: '500 Robux', priceBs: 6300, active: true },
  { packageId: 'rbx-1000', name: '1.000 Robux', description: '1.000 Robux', priceBs: 12000, active: true }
];






const DEFAULT_PLAYSTATION_PACKAGES = [
  { packageId: 'ps-1', name: 'PSN Card 1$', description: 'Saldo PlayStation de 1 USD', priceBs: 1648.08, active: true, stock: -1 },
  { packageId: 'ps-2', name: 'PSN Card 2$', description: 'Saldo PlayStation de 2 USD', priceBs: 2943.00, active: true, stock: -1 },
  { packageId: 'ps-5', name: 'PSN Card 5$', description: 'Saldo PlayStation de 5 USD', priceBs: 7946.64, active: true, stock: -1 },
  { packageId: 'ps-10', name: 'PSN Card 10$', description: 'Saldo PlayStation de 10 USD', priceBs: 12949.20, active: true, stock: -1 },
  { packageId: 'ps-20', name: 'PSN Card 20$', description: 'Saldo PlayStation de 20 USD', priceBs: 24599.12, active: true, stock: -1 },
  { packageId: 'ps-25', name: 'PSN Card 25$', description: 'Saldo PlayStation de 25 USD', priceBs: 29235.52, active: true, stock: -1 },
  { packageId: 'ps-50', name: 'PSN Card 50$', description: 'Saldo PlayStation de 50 USD', priceBs: 57257.70, active: true, stock: -1 },
  { packageId: 'ps-75', name: 'PSN Card 75$', description: 'Saldo PlayStation de 75 USD', priceBs: 85325.20, active: true, stock: -1 },
  { packageId: 'ps-100', name: 'PSN Card 100$', description: 'Saldo PlayStation de 100 USD', priceBs: 114515.40, active: true, stock: -1 }
];


const DEFAULT_DISCORD_PACKAGES = {
  'discord-nitro': [{ packageId: 'discord-nitro', name: 'Discord Nitro', description: 'Producto digital Discord Nitro', priceBs: 12300, image: 'images/packages/discord/Discord-nitro.webp', pointsPerPurchase: 1, active: true, stock: -1 }],
  'discord-basic': [{ packageId: 'discord-basic', name: 'Discord Basic', description: 'Producto digital Discord Basic', priceBs: 5300, image: 'images/packages/discord/Discord-nitro-basic.webp', pointsPerPurchase: 1, active: true, stock: -1 }]
};

const pointsLedgerSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'UserAuth', required: true, index: true },
  email: { type: String, lowercase: true, trim: true },
  amount: { type: Number, required: true },
  type: { type: String, enum: ['purchase', 'redeem', 'adjustment'], required: true },
  description: { type: String, default: '' },
  orderId: { type: String, default: '' },
  createdAt: { type: Date, default: Date.now }
});
pointsLedgerSchema.index({ orderId: 1, type: 1 }, { unique: true, partialFilterExpression: { orderId: { $gt: '' }, type: 'purchase' } });
const PointsLedger = mongoose.models.PointsLedger || mongoose.model('PointsLedger', pointsLedgerSchema);

const pointsRewardSchema = new mongoose.Schema({
  rewardId: { type: String, unique: true, required: true },
  name: { type: String, required: true, maxlength: 140 },
  description: { type: String, default: '', maxlength: 500 },
  pointsCost: { type: Number, required: true, min: 1 },
  type: { type: String, enum: ['coupon', 'digital', 'manual'], default: 'coupon' },
  stock: { type: Number, default: -1, min: -1 }, // -1 = ilimitado; 0 = agotado
  active: { type: Boolean, default: true },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now }
});
const PointsReward = mongoose.models.PointsReward || mongoose.model('PointsReward', pointsRewardSchema);

const pointsRedemptionSchema = new mongoose.Schema({
  redemptionCode: { type: String, unique: true, required: true },
  rewardId: { type: String, required: true },
  rewardName: { type: String, required: true },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'UserAuth', required: true, index: true },
  email: { type: String, lowercase: true, trim: true },
  pointsSpent: { type: Number, required: true },
  status: { type: String, enum: ['Pendiente', 'Entregado', 'Cancelado'], default: 'Pendiente' },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now }
});
const PointsRedemption = mongoose.models.PointsRedemption || mongoose.model('PointsRedemption', pointsRedemptionSchema);

const reviewSchema = new mongoose.Schema({
  productId: { type: String, required: true, index: true },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'UserAuth', required: true },
  userName: { type: String, required: true },
  avatarUrl: { type: String, default: '' },
  rating: { type: Number, required: true, min: 1, max: 5 },
  comment: { type: String, required: true, maxlength: 1200, trim: true },
  isTest: { type: Boolean, default: false, index: true },
  createdAt: { type: Date, default: Date.now }
});
reviewSchema.index({ productId: 1, userId: 1 }, { unique: true });
const Review = mongoose.models.Review || mongoose.model('Review', reviewSchema);

// Verificación de correo y recuperación de contraseña.
const emailVerificationSchema = new mongoose.Schema({
  email: { type: String, unique: true, required: true, lowercase: true, trim: true },
  codeHash: { type: String, required: true },
  expiresAt: { type: Date, required: true },
  lastSentAt: { type: Date, required: true },
  attempts: { type: Number, default: 0 },
  verifiedAt: { type: Date, default: null }
}, { timestamps: true });
const EmailVerification = mongoose.models.EmailVerification || mongoose.model('EmailVerification', emailVerificationSchema);
const passwordResetSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'UserAuth', required: true, index: true },
  tokenHash: { type: String, required: true, unique: true },
  expiresAt: { type: Date, required: true },
  usedAt: { type: Date, default: null }
}, { timestamps: true });
const PasswordReset = mongoose.models.PasswordReset || mongoose.model('PasswordReset', passwordResetSchema);

const emailHistorySchema = new mongoose.Schema({
  to: { type: String, required: true, lowercase: true, trim: true },
  type: { type: String, required: true },
  subject: { type: String, default: '' },
  status: { type: String, enum: ['sent', 'error'], default: 'sent' },
  error: { type: String, default: '' },
  createdAt: { type: Date, default: Date.now, index: true }
});
const EmailHistory = mongoose.models.EmailHistory || mongoose.model('EmailHistory', emailHistorySchema);

// -----------------------------------------------------------------------------
// UTILIDADES / MIDDLEWARE DE SEGURIDAD
// -----------------------------------------------------------------------------

const cleanEmail = value => String(value || '').trim().toLowerCase();
const cleanText = (value, max = 160) => String(value ?? '').trim().slice(0, max);
const validEmail = value => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(value || ''));
const validObjectId = value => mongoose.Types.ObjectId.isValid(value);
const bearerToken = req => {
  const header = req.headers.authorization || '';
  return header.startsWith('Bearer ') ? header.slice(7).trim() : '';
};
function signToken(user) {
  return jwt.sign({ sub: String(user._id), email: user.email, role: user.role || 'user', ver: Number(user.tokenVersion || 0) }, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN, issuer: 'strix-store' });
}
async function optionalAuth(req, res, next) {
  const token = bearerToken(req);
  if (!token) return next();
  try {
    const payload = jwt.verify(token, JWT_SECRET, { issuer: 'strix-store' });
    const user = await UserAuth.findById(payload.sub);
    if (user && user.active && Number(payload.ver || 0) === Number(user.tokenVersion || 0)) req.user = user;
  } catch (_) { /* La ruta pública puede continuar sin sesión; las protegidas la rechazarán. */ }
  next();
}
async function requireAuth(req, res, next) {
  const token = bearerToken(req);
  if (!token) return res.status(401).json({ success: false, error: 'Inicia sesión para continuar.' });
  try {
    const payload = jwt.verify(token, JWT_SECRET, { issuer: 'strix-store' });
    const user = await UserAuth.findById(payload.sub);
    if (!user || !user.active || Number(payload.ver || 0) !== Number(user.tokenVersion || 0)) return res.status(401).json({ success: false, error: 'Sesión inválida, revocada o usuario deshabilitado.' });
    req.user = user;
    next();
  } catch (_) {
    return res.status(401).json({ success: false, error: 'Token vencido o inválido.' });
  }
}
function requireAdmin(req, res, next) {
  if (!req.user || req.user.role !== 'admin') return res.status(403).json({ success: false, error: 'Acceso exclusivo para administradores.' });
  next();
}
const adminOnly = [requireAuth, requireAdmin];

async function sendAdminPush(title, body, url = '/admin.html', tag = 'strix-admin') {
  if (!PUSH_READY) return;
  try {
    const admins = await UserAuth.find({ role: 'admin', active: { $ne: false } }).select('_id').lean();
    if (!admins.length) return;
    const subscriptions = await PushSubscription.find({ audience: 'admin', userId: { $in: admins.map(user => user._id) } }).lean();
    const payload = JSON.stringify({ title, body, url, tag, icon: '/favicon.png', badge: '/favicon.png' });
    await Promise.all(subscriptions.map(async item => {
      try { await webpush.sendNotification({ endpoint: item.endpoint, keys: item.keys }, payload, { TTL: 3600 }); }
      catch (err) { if (err.statusCode === 404 || err.statusCode === 410) await PushSubscription.deleteOne({ _id: item._id }); else console.error('[Push admin]', err.message); }
    }));
  } catch (err) { console.error('[Push admin] Error:', err.message); }
}
async function createOrderPushToken(order) {
  const token = crypto.randomBytes(32).toString('hex');
  order.pushAccessTokenHash = crypto.createHash('sha256').update(token).digest('hex');
  order.pushAccessTokenExpiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
  await order.save();
  return token;
}
async function sendCustomerOrderPush(order) {
  if (!PUSH_READY || !order?.orderId) return;
  try {
    if (order.userId) {
      const owner = await UserAuth.findById(order.userId).select('preferences').lean();
      if (owner?.preferences?.pushOrderUpdates === false) return;
    }
    const subs = await PushSubscription.find({ audience: 'customer', orderIds: order.orderId }).lean();
    const id = String(order.productId || '').toLowerCase(), category = String(order.category || '').toLowerCase();
    let title = '¡Tu pedido está completado!', body = 'Tu pedido ' + order.orderId + ' fue completado con éxito.';
    if (id === 'free-fire' || id === 'freefire') { title = '¡Recarga completada con éxito!'; body = 'Tu recarga de Free Fire ya fue procesada. Pedido: ' + order.orderId; }
    else if (category.includes('gift') || ['playstation','xbox','nintendo','steam','eneba','discord-nitro'].includes(id)) { title = '¡Tu Gift Card está lista!'; body = 'El código de tu pedido ' + order.orderId + ' fue enviado a tu correo.'; }
    else if (category.includes('subscription') || ['spotify','canva','duolingo','netflix','hbo-max','disney-plus'].includes(id)) { title = '¡Tu suscripción está lista!'; body = 'Tu pedido ' + order.orderId + ' fue completado. Revisa tu correo.'; }
    const payload = JSON.stringify({ title, body, url: '/cuenta/perfil/mis-compras/', tag: 'cliente-pedido-' + order.orderId, icon: '/favicon.png', badge: '/favicon.png' });
    await Promise.all(subs.map(async item => {
      try { await webpush.sendNotification({ endpoint: item.endpoint, keys: item.keys }, payload, { TTL: 3600 }); }
      catch (err) { if (err.statusCode === 404 || err.statusCode === 410) await PushSubscription.deleteOne({ _id: item._id }); else console.error('[Push cliente]', err.message); }
    }));
  } catch (err) { console.error('[Push cliente] Error:', err.message); }
}

// Comprueba IP bloqueada antes de procesar la petición. No bloquea health checks ni preflight.
app.use(async (req, res, next) => {
  req.clientIp = String(req.ip || req.socket.remoteAddress || 'unknown').replace(/^::ffff:/, '');
  if (req.method === 'OPTIONS' || req.path === '/' || req.path === '/api/health') return next();
  try {
    const blocked = await BlockedIp.findOne({ ip: req.clientIp }).lean();
    if (blocked) return res.status(403).json({ success: false, error: 'Tu dirección IP está bloqueada.', reason: blocked.reason });
  } catch (err) {
    console.error('[IP] No se pudo consultar la lista de bloqueo:', err.message);
  }
  next();
});

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter(req, file, cb) {
    const allowed = ['image/jpeg', 'image/png', 'image/webp'];
    if (!allowed.includes(file.mimetype)) return cb(new Error('El comprobante debe ser JPG, PNG o WEBP.'));
    cb(null, true);
  }
});
function getReceipt(req) {
  if (req.file) return `data:${req.file.mimetype};base64,${req.file.buffer.toString('base64')}`;
  const raw = req.body?.receiptImage || req.body?.comprobanteBase64 || '';
  if (typeof raw !== 'string') return '';
  if (raw.length > 7 * 1024 * 1024) throw new Error('El comprobante supera el tamaño permitido.');
  if (raw && !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(raw)) throw new Error('Formato de comprobante no válido.');
  return raw;
}
function makeOrderId() {
  return `SX-${crypto.randomBytes(4).readUInt32BE(0).toString(36).toUpperCase().padStart(5, '0').slice(-5)}`;
}
function publicUser(user) {
  return { id: String(user._id), nombre: user.nombre, email: user.email, telefono: user.telefono || '', foto: user.foto || '', role: user.role, totalCompras: user.totalCompras || 0, points: user.points || 0, preferences: { pushOrderUpdates: user.preferences?.pushOrderUpdates !== false }, createdAt: user.createdAt };
}

// -----------------------------------------------------------------------------
// NOTIFICACIONES PUSH (solo administradores autenticados)
// -----------------------------------------------------------------------------
app.get('/api/push/public-key', (req, res) => {
  if (!PUSH_READY) return res.status(503).json({ success: false, enabled: false, error: 'Las notificaciones todavía no están configuradas.' });
  res.json({ success: true, enabled: true, publicKey: VAPID_PUBLIC_KEY });
});
app.post('/api/admin/push/subscribe', ...adminOnly, async (req, res) => {
  if (!PUSH_READY) return res.status(503).json({ success: false, error: 'Las notificaciones todavía no están configuradas en el servidor.' });
  const sub = req.body?.subscription;
  if (!sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth) return res.status(400).json({ success: false, error: 'Suscripción push no válida.' });
  await PushSubscription.findOneAndUpdate(
    { endpoint: sub.endpoint, audience: 'admin', userId: req.user._id },
    { $set: { keys: sub.keys, audience: 'admin', userId: req.user._id, orderIds: [], userAgent: cleanText(req.headers['user-agent'], 300), updatedAt: new Date() } },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );
  res.json({ success: true, message: 'Notificaciones administrativas activadas.' });
});
app.delete('/api/admin/push/unsubscribe', ...adminOnly, async (req, res) => {
  const endpoint = cleanText(req.body?.endpoint, 3000);
  if (!endpoint) return res.status(400).json({ success: false, error: 'Falta el endpoint de suscripción.' });
  await PushSubscription.deleteOne({ endpoint, audience: 'admin', userId: req.user._id });
  res.json({ success: true });
});
app.post('/api/push/orders/:orderId/subscribe', async (req, res) => {
  if (!PUSH_READY) return res.status(503).json({ success: false, error: 'Las notificaciones todavía no están configuradas.' });
  const orderId = cleanText(req.params.orderId, 60), token = String(req.body?.pushToken || ''), sub = req.body?.subscription;
  if (!orderId || !/^[a-f0-9]{64}$/i.test(token)) return res.status(400).json({ success: false, error: 'No se pudo validar el acceso a este pedido.' });
  if (!sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth) return res.status(400).json({ success: false, error: 'Suscripción push no válida.' });
  const order = await Order.findOne({ orderId }).select('+pushAccessTokenHash +pushAccessTokenExpiresAt');
  if (!order || !order.pushAccessTokenHash || !order.pushAccessTokenExpiresAt || order.pushAccessTokenExpiresAt < new Date()) return res.status(403).json({ success: false, error: 'El acceso a notificaciones de este pedido ha caducado.' });
  const supplied = crypto.createHash('sha256').update(token).digest(), stored = Buffer.from(order.pushAccessTokenHash, 'hex');
  if (stored.length !== supplied.length || !crypto.timingSafeEqual(stored, supplied)) return res.status(403).json({ success: false, error: 'No tienes permiso para recibir avisos de este pedido.' });
  await PushSubscription.findOneAndUpdate(
    { endpoint: sub.endpoint, audience: 'customer', userId: order.userId || null },
    { $set: { keys: sub.keys, audience: 'customer', userId: order.userId || null, userAgent: cleanText(req.headers['user-agent'], 300), updatedAt: new Date() }, $addToSet: { orderIds: order.orderId } },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );
  try {
    await webpush.sendNotification({ endpoint: sub.endpoint, keys: sub.keys }, JSON.stringify({
      title: 'Tu pedido está en revisión',
      body: 'Un administrador lo verá lo antes posible. ID del pedido: ' + order.orderId,
      url: '/', tag: 'cliente-pedido-recibido-' + order.orderId, icon: '/favicon.png', badge: '/favicon.png'
    }), { TTL: 3600 });
  } catch (err) {
    if (err.statusCode === 404 || err.statusCode === 410) await PushSubscription.deleteOne({ endpoint: sub.endpoint, audience: 'customer', userId: order.userId || null });
    else console.error('[Push cliente] No se pudo enviar la confirmación inicial:', err.message);
  }
  res.json({ success: true, message: 'Notificaciones activadas para este pedido.' });
});

// -----------------------------------------------------------------------------
// HEALTH
// -----------------------------------------------------------------------------
app.get('/', (req, res) => res.json({ service: 'STRIX Store API', status: 'online', version: '2.0.0' }));
app.get('/api/health', (req, res) => res.json({ success: true, status: 'ok', database: mongoose.connection.readyState === 1 ? 'connected' : 'connecting' }));

// -----------------------------------------------------------------------------
// FREE FIRE UID - HL Gaming API v2 con rotación segura de hasta seis cuentas.
// HL_API_KEY se conserva como alias de la cuenta 1 para no interrumpir la configuración actual.
// Configuración: HL_API_KEY_1 (o HL_API_KEY), HL_API_KEY_2 ... HL_API_KEY_6.
let hlNextKeyIndex = 0;
const hlKeyBlockedUntil = new Map(); // Cuenta temporalmente apartada tras error 401/403/429.

function getHlGamingKeys() {
  const configured = [
    process.env.HL_API_KEY_1 || process.env.HL_API_KEY,
    process.env.HL_API_KEY_2,
    process.env.HL_API_KEY_3,
    process.env.HL_API_KEY_4,
    process.env.HL_API_KEY_5,
    process.env.HL_API_KEY_6
  ];
  const seen = new Set();
  return configured
    .map((key, index) => ({ key: String(key || '').trim(), account: index + 1 }))
    .filter(item => {
      if (!item.key || seen.has(item.key)) return false;
      seen.add(item.key);
      return true;
    });
}

function getHlErrorStatus(response, payload) {
  const value = payload?.error?.status || payload?.error?.httpStatus || response.status;
  const status = Number(value);
  return Number.isFinite(status) ? status : response.status;
}

function getHlSafeError(status) {
  if (status === 401) return 'La clave HL Gaming no es válida o está revocada.';
  if (status === 403) return 'HL Gaming no permite esta consulta con la cuenta o el plan actual.';
  if (status === 429) return 'La cuota de las cuentas HL Gaming configuradas se ha agotado.';
  return 'HL Gaming no está disponible temporalmente.';
}

async function processUidVerification(rawUid, ip) {
  const uid = cleanText(rawUid, 24);
  if (!/^[0-9]{6,15}$/.test(uid)) {
    await VerificationLog.create({ ip, uid, success: false, playerName: '', error: 'UID con formato no válido.' });
    return { valid: false, error: 'Introduce un UID numérico válido (entre 6 y 15 dígitos).' };
  }

  const region = 'US';
  try {
    const cached = await CacheModel.findOne({ uid }).lean();
    if (cached) {
      // Los resultados negativos se conservan 10 minutos para no gastar
      // otra petición por el mismo UID inexistente.
      if (cached.valid === false) {
        const age = Date.now() - new Date(cached.createdAt || 0).getTime();
        if (age >= 0 && age < 10 * 60 * 1000) {
          await VerificationLog.create({ ip, uid, success: false, playerName: '', error: 'UID no encontrado (caché).' });
          return { valid: false, error: 'UID no encontrado en la región seleccionada.', cached: true };
        }
        await CacheModel.deleteOne({ _id: cached._id });
      } else if (cached.nombre) {
        await VerificationLog.create({ ip, uid, success: true, playerName: cached.nombre, error: '' });
        return { valid: true, AccountName: cached.nombre, playerName: cached.nombre, cached: true };
      }
    }

    const configuredKeys = getHlGamingKeys();
    if (!configuredKeys.length) {
      return { valid: false, error: 'El servicio de verificación no está configurado. Añade HL_API_KEY o HL_API_KEY_1 en Render.' };
    }
    const now = Date.now();
    const keys = configuredKeys.filter(item => (hlKeyBlockedUntil.get(item.account) || 0) <= now);
    if (!keys.length) {
      return { valid: false, error: 'Todas las cuentas HL Gaming están temporalmente bloqueadas por errores de clave, permisos o cuota. Revisa las variables y cuotas en HL Gaming.' };
    }

    // Reparte las consultas entre las claves disponibles. Si una clave falla
    // por autenticación, permisos o cuota, prueba la siguiente sin repetir UID
    // inexistentes ni hacer reintentos ilimitados.
    const firstIndex = hlNextKeyIndex % keys.length;
    let lastAccountError = null;

    for (let attempt = 0; attempt < keys.length; attempt++) {
      const index = (firstIndex + attempt) % keys.length;
      const account = keys[index];
      const url = new URL('https://apis.hlgamingofficial.com/apis/games/modules/freefire/accounts/validation/accountValidation');
      url.searchParams.set('uid', uid);
      url.searchParams.set('region', region);

      let response;
      let payload;
      try {
        response = await fetch(url, {
          method: 'GET',
          headers: { 'X-API-KEY': account.key, 'Accept': 'application/json' },
          signal: AbortSignal.timeout(12000)
        });
        const bodyText = await response.text();
        try { payload = JSON.parse(bodyText); }
        catch (_) {
          console.error('[Free Fire] HL Gaming devolvió una respuesta no JSON. HTTP:', response.status, 'Cuenta:', account.account);
          await VerificationLog.create({ ip, uid, success: false, playerName: '', error: 'Respuesta inválida de HL Gaming.' });
          return { valid: false, error: 'El verificador recibió una respuesta inesperada. Inténtalo más tarde.' };
        }
      } catch (requestError) {
        // Un fallo de red/timeout suele afectar al proveedor completo. No se
        // multiplican llamadas a las otras cinco claves por un problema global.
        throw requestError;
      }

      const status = getHlErrorStatus(response, payload);
      if (!response.ok || payload?.error) {
        const providerMessage = cleanText(payload?.error?.message || payload?.error?.description || payload?.message || '', 180);
        const safeMessage = getHlSafeError(status);
        console.warn('[Free Fire] HL Gaming error:', { status, account: account.account, message: providerMessage });

        if ([401, 403, 429].includes(status)) {
          lastAccountError = safeMessage;
          // No volver a gastar cuota con una clave que ya sabemos que falló.
          // Se vuelve a probar automáticamente después de 24 horas.
          hlKeyBlockedUntil.set(account.account, Date.now() + 24 * 60 * 60 * 1000);
          hlNextKeyIndex = (index + 1) % keys.length;
          continue;
        }

        await VerificationLog.create({ ip, uid, success: false, playerName: '', error: safeMessage });
        return { valid: false, error: safeMessage };
      }

      // Cualquier respuesta válida de la API consume solo una cuenta.
      hlNextKeyIndex = (index + 1) % keys.length;
      const result = payload?.data || payload;

      // exists:false significa que el jugador no existe en US. No es un fallo
      // de la clave: se detiene aquí y NO se consulta ninguna otra cuenta.
      if (result?.exists === false) {
        await CacheModel.updateOne(
          { uid },
          { $set: { nombre: '', valid: false, createdAt: new Date() } },
          { upsert: true }
        );
        await VerificationLog.create({ ip, uid, success: false, playerName: '', error: 'UID no encontrado en HL Gaming.' });
        return { valid: false, error: 'UID no encontrado en la región seleccionada.', cached: false };
      }

      const playerName = cleanText(result?.metadata?.nickname || result?.nickname || '', 100);
      if (result?.exists !== true || !playerName) {
        await VerificationLog.create({ ip, uid, success: false, playerName: '', error: 'Respuesta incompleta de HL Gaming.' });
        return { valid: false, error: 'HL Gaming no pudo confirmar la cuenta. Inténtalo más tarde.' };
      }

      await CacheModel.updateOne(
        { uid },
        { $set: { nombre: playerName, valid: true, createdAt: new Date() } },
        { upsert: true }
      );
      await VerificationLog.create({ ip, uid, success: true, playerName, error: '' });
      return { valid: true, AccountName: playerName, playerName, cached: false };
    }

    const finalError = lastAccountError || 'No hay cuentas HL Gaming disponibles.';
    await VerificationLog.create({ ip, uid, success: false, playerName: '', error: finalError });
    return { valid: false, error: finalError };
  } catch (err) {
    try { await VerificationLog.create({ ip, uid, success: false, playerName: '', error: err.message }); } catch (_) {}
    console.error('[Free Fire] Error de verificación HL Gaming:', err.message);
    return { valid: false, error: 'No se pudo conectar con HL Gaming. Inténtalo más tarde.' };
  }
}
app.get('/verificar', verifyLimiter, async (req, res) => {
  const product = await Product.findOne({ productId: 'free-fire' }).select('maintenance maintenanceMessage').lean();
  if (product?.maintenance) return res.status(423).json({ valid: false, maintenance: true, error: product.maintenanceMessage || 'Free Fire está en mantenimiento.' });
  const result = await processUidVerification(req.query.uid, req.clientIp);
  res.json(result);
});
app.post('/api/verificar-id', verifyLimiter, async (req, res) => {
  const productId = cleanText(req.body?.productId || 'free-fire', 100);
  const product = await Product.findOne({ productId }).select('maintenance maintenanceMessage').lean();
  if (product?.maintenance) return res.status(423).json({ success: false, valid: false, maintenance: true, error: product.maintenanceMessage || 'Este juego está en mantenimiento.' });
  const result = await processUidVerification(req.body?.uid, req.clientIp);
  res.json({ success: result.valid, valid: result.valid, playerName: result.playerName || result.AccountName || null, AccountName: result.AccountName || null, cached: !!result.cached, error: result.error || null });
});

// -----------------------------------------------------------------------------
// AUTH - registro, login compatible y Google ID token real verificado
// -----------------------------------------------------------------------------

function hashSecret(value) { return crypto.createHash('sha256').update(String(value)).digest('hex'); }
async function sendTransactionalEmail({ to, subject, html }) {
  if (!RESEND_API_KEY || !EMAIL_FROM) throw new Error('Resend no está configurado (RESEND_API_KEY / EMAIL_FROM).');
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST', headers: { Authorization: `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: EMAIL_FROM, to: [to], subject, html }), signal: AbortSignal.timeout(15000)
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.message || `Resend respondió ${response.status}`);
  return result;
}
function brandedEmail(title, body, options = {}) {
  const logo = EMAIL_LOGO_URL ? `<img src="${escapeHtml(EMAIL_LOGO_URL)}" alt="STRIX" style="display:block;width:150px;max-width:100%;max-height:55px;margin:0 auto">` : '<strong style="display:block;text-align:center;font-size:26px;letter-spacing:2px;color:#fff">STRI<span style="color:#c6ff00">X</span></strong>';
  const centered = options.centerLogo === true;
  const iconCss = options.playstationIcon ? '<link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.5.2/css/brands.min.css">' : '';
  const headerStyle = centered ? 'padding:26px 20px;text-align:center' : 'padding:28px';
  return `<!doctype html><html><head><meta charset="utf-8">${iconCss}</head><body style="margin:0;background:#090b09;color:#f4f6f1;font-family:Arial,sans-serif;padding:24px 10px"><div style="width:100%;max-width:560px;margin:0 auto;background:#111511;border:1px solid #293029;border-radius:16px;overflow:hidden;box-sizing:border-box"><div style="${headerStyle}">${logo}</div><div style="height:3px;background:#c6ff00"></div><div style="padding:26px 20px;box-sizing:border-box"><h1 style="font-size:22px;line-height:1.3;margin:0 0 16px;overflow-wrap:anywhere">${escapeHtml(title)}</h1>${body}<p style="margin-top:28px;font-weight:bold">STRIX Store</p></div></div></body></html>`;
}

// Solicitar código de verificación de correo (6 dígitos, 10 minutos, cooldown 60 s).
app.post('/api/auth/send-code', authLimiter, async (req, res) => {
  try {
    const email = cleanEmail(req.body?.email);
    if (!validEmail(email)) return res.status(400).json({ success: false, message: 'Introduce un correo válido.' });
    if (await UserAuth.exists({ email })) return res.status(409).json({ success: false, message: 'Este correo ya está registrado.' });
    const previous = await EmailVerification.findOne({ email });
    if (previous && Date.now() - previous.lastSentAt.getTime() < 60000) return res.status(429).json({ success: false, message: 'Espera un minuto antes de solicitar otro código.' });
    const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    await EmailVerification.findOneAndUpdate({ email }, { $set: { codeHash: hashSecret(code), expiresAt: new Date(Date.now() + 10 * 60 * 1000), lastSentAt: new Date(), attempts: 0, verifiedAt: null } }, { upsert: true, new: true });
    const html = brandedEmail('Verifica tu correo', `<p style="color:#b8c0b4;line-height:1.6">Usa este código para verificar tu correo electrónico:</p><div style="background:#090c09;border:1px solid #2b3429;border-radius:12px;padding:20px;text-align:center;font-size:32px;letter-spacing:8px;font-weight:bold;color:#c6ff00">${code}</div><p style="color:#b8c0b4">El código caduca en 10 minutos. Si no solicitaste esta verificación, ignora este mensaje.</p>`);
    await sendTransactionalEmail({ to: email, subject: 'Tu código de verificación STRIX', html });
    res.json({ success: true, message: 'Código enviado. Revisa tu correo.' });
  } catch (err) { console.error('[Email verification]', err.message); res.status(503).json({ success: false, message: 'No se pudo enviar el código. Comprueba la configuración de correo.' }); }
});

app.post('/api/auth/verify-code', verifyLimiter, async (req, res) => {
  const email = cleanEmail(req.body?.email);
  const code = String(req.body?.code || '').trim();
  const record = await EmailVerification.findOne({ email });
  if (!record || record.expiresAt < new Date() || record.attempts >= 5) return res.status(400).json({ success: false, message: 'El código ha caducado o ya no es válido.' });
  if (!/^\d{6}$/.test(code) || hashSecret(code) !== record.codeHash) {
    record.attempts += 1; await record.save();
    return res.status(400).json({ success: false, message: 'El código introducido no es correcto.' });
  }
  record.verifiedAt = new Date(); await record.save();
  res.json({ success: true, message: 'Correo verificado correctamente.' });
});

app.post('/api/auth/forgot-password', authLimiter, async (req, res) => {
  try {
    const email = cleanEmail(req.body?.email);
    if (!validEmail(email)) return res.status(400).json({ success: false, message: 'Introduce un correo válido.' });
    const user = await UserAuth.findOne({ email, active: true });
    // Respuesta uniforme para no revelar si una dirección está registrada.
    if (user) {
      const token = crypto.randomBytes(32).toString('hex');
      await PasswordReset.updateMany({ userId: user._id, usedAt: null }, { $set: { usedAt: new Date() } });
      await PasswordReset.create({ userId: user._id, tokenHash: hashSecret(token), expiresAt: new Date(Date.now() + 30 * 60 * 1000) });
      const resetUrl = `${(process.env.FRONTEND_BASE_URL || 'https://strixstore.com').replace(/\/$/, '')}/reset-password.html?token=${encodeURIComponent(token)}`;
      const html = brandedEmail('Restablece tu contraseña', `<p style="color:#b8c0b4;line-height:1.6">Recibimos una solicitud para cambiar la contraseña de tu cuenta STRIX.</p><p><a href="${escapeHtml(resetUrl)}" style="display:inline-block;background:#c6ff00;color:#090b09;padding:14px 22px;border-radius:8px;text-decoration:none;font-weight:bold">RESTABLECER CONTRASEÑA</a></p><p style="color:#b8c0b4">Este enlace caduca en 30 minutos. Si no solicitaste el cambio, ignora este correo.</p>`);
      await sendTransactionalEmail({ to: email, subject: 'Restablece tu contraseña STRIX', html });
    }
    res.json({ success: true, message: 'Si existe una cuenta con ese correo, recibirás instrucciones para restablecer la contraseña.' });
  } catch (err) { console.error('[Password reset request]', err.message); res.status(503).json({ success: false, message: 'No se pudo procesar la solicitud.' }); }
});

app.post('/api/auth/reset-password', authLimiter, async (req, res) => {
  const token = String(req.body?.token || '');
  const password = String(req.body?.password || '');
  if (token.length < 32 || password.length < 8 || password.length > 100) return res.status(400).json({ success: false, message: 'Enlace o contraseña no válidos. La contraseña debe tener al menos 8 caracteres.' });
  const reset = await PasswordReset.findOne({ tokenHash: hashSecret(token), usedAt: null, expiresAt: { $gt: new Date() } });
  if (!reset) return res.status(400).json({ success: false, message: 'El enlace ha caducado o ya fue utilizado.' });
  const passwordHash = await bcrypt.hash(password, 12);
  await UserAuth.updateOne({ _id: reset.userId }, { $set: { passwordHash }, $unset: { password: 1 }, $inc: { tokenVersion: 1 } });
  reset.usedAt = new Date(); await reset.save();
  res.json({ success: true, message: 'Contraseña actualizada. Ya puedes iniciar sesión.' });
});

app.post('/api/auth/register', authLimiter, async (req, res) => {
  try {
    const nombre = cleanText(req.body?.nombre, 100);
    const email = cleanEmail(req.body?.email);
    const telefono = cleanText(req.body?.telefono, 30);
    const password = String(req.body?.password || '');
    if (!nombre || !validEmail(email) || password.length < 8 || password.length > 100) {
      return res.status(400).json({ success: false, message: 'Completa los datos. La contraseña debe tener al menos 8 caracteres.' });
    }
    if (await UserAuth.exists({ email })) return res.status(409).json({ success: false, message: 'Este correo ya está registrado.' });
    const verifiedEmail = await EmailVerification.findOne({ email, verifiedAt: { $gt: new Date(Date.now() - 30 * 60 * 1000) }, expiresAt: { $gt: new Date() } });
    if (!verifiedEmail) return res.status(403).json({ success: false, message: 'Primero verifica tu correo electrónico.' });
    const passwordHash = await bcrypt.hash(password, 12);
    const user = await UserAuth.create({ nombre, email, telefono, passwordHash });
    await EmailVerification.deleteOne({ _id: verifiedEmail._id });
    return res.status(201).json({ success: true, message: '¡Cuenta creada exitosamente!', token: signToken(user), user: publicUser(user) });
  } catch (err) {
    if (err.code === 11000) return res.status(409).json({ success: false, message: 'Este correo ya está registrado.' });
    console.error('[Auth register]', err.message);
    res.status(500).json({ success: false, message: 'Error interno al registrar usuario.' });
  }
});

app.post('/api/auth/login', authLimiter, async (req, res) => {
  try {
    const email = cleanEmail(req.body?.email);
    const password = String(req.body?.password || '');
    if (!validEmail(email) || !password) return res.status(400).json({ success: false, message: 'Correo y contraseña son obligatorios.' });
    const user = await UserAuth.findOne({ email }).select('+password +passwordHash');
    if (!user || !user.active) return res.status(401).json({ success: false, message: 'Correo o contraseña incorrectos.' });
    let ok = false;
    if (user.passwordHash) ok = await bcrypt.compare(password, user.passwordHash);
    else if (user.password) {
      // Migración segura de usuarios antiguos: compara la clave heredada, la convierte a bcrypt y elimina el texto plano.
      ok = user.password === password;
      if (ok) {
        user.passwordHash = await bcrypt.hash(password, 12);
        user.password = undefined;
        await user.save();
      }
    }
    if (!ok) return res.status(401).json({ success: false, message: 'Correo o contraseña incorrectos.' });
    return res.json({ success: true, token: signToken(user), user: publicUser(user) });
  } catch (err) {
    console.error('[Auth login]', err.message);
    res.status(500).json({ success: false, message: 'Error al iniciar sesión.' });
  }
});

app.post('/api/auth/google', authLimiter, async (req, res) => {
  try {
    const credential = req.body?.credential || req.body?.token;
    if (!GOOGLE_CLIENT || !credential) return res.status(503).json({ success: false, message: 'El inicio de sesión con Google no está configurado.' });
    const ticket = await GOOGLE_CLIENT.verifyIdToken({ idToken: credential, audience: GOOGLE_CLIENT_ID });
    const payload = ticket.getPayload();
    if (!payload?.email || !payload.email_verified || !payload.sub) return res.status(401).json({ success: false, message: 'La cuenta de Google no está verificada.' });
    const email = cleanEmail(payload.email);
    let user = await UserAuth.findOne({ email });
    if (!user) {
      user = await UserAuth.create({ nombre: cleanText(payload.name || 'Usuario STRIX', 100), email, googleId: payload.sub, foto: cleanText(payload.picture || '', 500) });
    } else {
      if (user.googleId && user.googleId !== payload.sub) return res.status(409).json({ success: false, message: 'Esta cuenta tiene un método de acceso distinto.' });
      user.googleId = payload.sub;
      if (payload.picture) user.foto = cleanText(payload.picture, 500);
      await user.save();
    }
    if (!user.active) return res.status(403).json({ success: false, message: 'Esta cuenta está deshabilitada.' });
    res.json({ success: true, token: signToken(user), user: publicUser(user) });
  } catch (err) {
    console.error('[Google Auth]', err.message);
    res.status(401).json({ success: false, message: 'No se pudo verificar la cuenta de Google.' });
  }
});


app.post('/api/auth/google/access-token', authLimiter, async (req, res) => {
  try {
    const accessToken = String(req.body?.accessToken || '').trim();

    if (!GOOGLE_CLIENT || !accessToken) {
      return res.status(400).json({
        success: false,
        message: 'Falta el token de acceso de Google.'
      });
    }

    // Google valida el Access Token y devuelve sus datos y permisos.
    const tokenInfo = await GOOGLE_CLIENT.getTokenInfo(accessToken);

    if (tokenInfo.aud && tokenInfo.aud !== GOOGLE_CLIENT_ID) {
      return res.status(401).json({
        success: false,
        message: 'El token no pertenece a STRIX Store.'
      });
    }

    const scopes = tokenInfo.scopes || [];
    if (!scopes.includes('email')) {
      return res.status(401).json({
        success: false,
        message: 'El token no tiene permiso para consultar el correo.'
      });
    }

    // Obtener el perfil del usuario directamente desde Google.
    const googleResponse = await fetch(
      'https://www.googleapis.com/oauth2/v3/userinfo',
      {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(10000)
      }
    );

    if (!googleResponse.ok) {
      return res.status(401).json({
        success: false,
        message: 'Google rechazó el token de acceso.'
      });
    }

    const profile = await googleResponse.json();

    if (!profile.email || !profile.email_verified || !profile.sub) {
      return res.status(401).json({
        success: false,
        message: 'La cuenta de Google no está verificada.'
      });
    }

    const email = cleanEmail(profile.email);
    let user = await UserAuth.findOne({ email });

    if (!user) {
      user = await UserAuth.create({
        nombre: cleanText(profile.name || 'Usuario STRIX', 100),
        email,
        googleId: profile.sub,
        foto: cleanText(profile.picture || '', 500)
      });
    } else {
      if (user.googleId && user.googleId !== profile.sub) {
        return res.status(409).json({
          success: false,
          message: 'Esta cuenta tiene un método de acceso distinto.'
        });
      }

      user.googleId = profile.sub;
      if (profile.picture) user.foto = cleanText(profile.picture, 500);
      await user.save();
    }

    if (!user.active) {
      return res.status(403).json({
        success: false,
        message: 'Esta cuenta está deshabilitada.'
      });
    }

    return res.json({
      success: true,
      token: signToken(user),
      user: publicUser(user)
    });
  } catch (err) {
    console.error('[Google Access Token Auth]', err.message);
    return res.status(401).json({
      success: false,
      message: 'No se pudo verificar la cuenta de Google.'
    });
  }
});

app.post('/api/auth/change-password', requireAuth, authLimiter, async (req, res) => {
  const currentPassword = String(req.body?.currentPassword || '');
  const newPassword = String(req.body?.newPassword || '');
  if (newPassword.length < 8 || newPassword.length > 100) return res.status(400).json({ success: false, error: 'La nueva contraseña debe tener entre 8 y 100 caracteres.' });
  const user = await UserAuth.findById(req.user._id).select('+password +passwordHash');
  if (!user) return res.status(401).json({ success: false, error: 'La cuenta ya no está disponible.' });
  if (!user.passwordHash && !user.password) return res.status(400).json({ success: false, error: 'Esta cuenta usa Google y todavía no tiene una contraseña. Utiliza “Olvidé mi contraseña” para crear una.' });
  const valid = user.passwordHash ? await bcrypt.compare(currentPassword, user.passwordHash) : user.password === currentPassword;
  if (!valid) return res.status(400).json({ success: false, error: 'La contraseña actual no es correcta.' });
  user.passwordHash = await bcrypt.hash(newPassword, 12);
  user.password = undefined;
  user.tokenVersion = Number(user.tokenVersion || 0) + 1;
  await user.save();
  return res.json({ success: true, message: 'Contraseña actualizada. Las demás sesiones se cerraron.', token: signToken(user), user: publicUser(user) });
});
app.post('/api/auth/revoke-sessions', requireAuth, async (req, res) => {
  await UserAuth.updateOne({ _id: req.user._id }, { $inc: { tokenVersion: 1 } });
  return res.json({ success: true, message: 'Todas las sesiones han sido cerradas.' });
});
app.put('/api/auth/preferences', requireAuth, async (req, res) => {
  if (typeof req.body?.pushOrderUpdates !== 'boolean') return res.status(400).json({ success: false, error: 'Preferencias no válidas.' });
  const user = await UserAuth.findByIdAndUpdate(req.user._id, { $set: { 'preferences.pushOrderUpdates': req.body.pushOrderUpdates } }, { new: true, runValidators: true });
  return res.json({ success: true, user: publicUser(user) });
});
app.get('/api/auth/usuario', requireAuth, async (req, res) => res.json({ success: true, user: publicUser(req.user) }));
app.get('/api/auth/me', requireAuth, async (req, res) => res.json({ success: true, user: publicUser(req.user) }));
app.get('/api/mi-cuenta/pedidos', requireAuth, async (req, res) => {
  const orders = await Order.find({
    isTest: { $ne: true },
    $or: [{ userId: req.user._id }, { email: req.user.email }]
  }).sort({ createdAt: -1 }).limit(200)
    .select('orderId productId productName category packageType amountBs status createdAt paymentVerified paymentVerificationStatus').lean();
  const productIds = [...new Set(orders.map(order => order.productId).filter(Boolean))];
  const productNames = [...new Set(orders.map(order => order.productName).filter(Boolean))];
  const products = productIds.length || productNames.length
    ? await Product.find({ $or: [
        ...(productIds.length ? [{ productId: { $in: productIds } }] : []),
        ...(productNames.length ? [{ name: { $in: productNames } }] : [])
      ] }).select('productId name image coverImage').lean()
    : [];
  const normalizeImagePath = value => {
    const path = String(value || '').trim();
    if (!path) return '';
    if (path.startsWith('http://') || path.startsWith('https://') || path.startsWith('//') || path.startsWith('/')) return path;
    return '/' + (path.startsWith('./') ? path.slice(2) : path);
  };
  const productImages = new Map();
  products.forEach(product => {
    const image = normalizeImagePath(product.image || product.coverImage);
    if (image) {
      productImages.set(String(product.productId || '').toLowerCase(), image);
      productImages.set(String(product.name || '').trim().toLowerCase(), image);
    }
  });
  const ordersWithImages = orders.map(order => {
    const productId = String(order.productId || '').trim().toLowerCase();
    const productName = String(order.productName || '').trim().toLowerCase();
    let productImage = productImages.get(productId) || productImages.get(productName) || '';
    if (!productImage && (productId.includes('free-fire') || productId.includes('freefire') || productName.includes('free fire'))) {
      productImage = '/images/games/free-fire.webp';
    }
    return { ...order, productImage };
  });
  res.set('Cache-Control', 'no-store, max-age=0');
  res.json({ success: true, orders: ordersWithImages });
});
app.put('/api/auth/usuario', requireAuth, async (req, res) => {
  const updates = {};
  if (req.body?.nombre !== undefined) updates.nombre = cleanText(req.body.nombre, 100);
  if (req.body?.telefono !== undefined) updates.telefono = cleanText(req.body.telefono, 30);
  if (req.body?.foto !== undefined) updates.foto = cleanText(req.body.foto, 1000);
  const user = await UserAuth.findByIdAndUpdate(req.user._id, { $set: updates }, { new: true, runValidators: true });
  res.json({ success: true, user: publicUser(user) });
});

// Login específico de admin: el usuario debe tener role=admin. El primer admin se crea desde ADMIN_EMAIL/ADMIN_PASSWORD.
app.post('/api/admin/auth/login', authLimiter, async (req, res) => {
  const email = cleanEmail(req.body?.email);
  const password = String(req.body?.password || '');
  const user = await UserAuth.findOne({ email }).select('+password +passwordHash');
  if (!user || !user.active || user.role !== 'admin') return res.status(401).json({ success: false, message: 'Credenciales de administrador incorrectas.' });
  let ok = user.passwordHash ? await bcrypt.compare(password, user.passwordHash) : user.password === password;
  if (!ok) return res.status(401).json({ success: false, message: 'Credenciales de administrador incorrectas.' });
  if (!user.passwordHash && user.password) {
    user.passwordHash = await bcrypt.hash(password, 12);
    user.password = undefined;
    await user.save();
  }
  res.json({ success: true, token: signToken(user), user: publicUser(user) });
});

// -----------------------------------------------------------------------------
// PEDIDOS + PAGO MÓVIL. La referencia confirmada queda única en MongoDB.
// -----------------------------------------------------------------------------
async function resolveAuthoritativePaymentAmount(body) {
  const allowClientAmount = String(process.env.ALLOW_CLIENT_AMOUNT_FOR_PAYMENT || 'false').toLowerCase() === 'true';
  const productId = cleanText(body.productId || body.productoId, 100);
  const packageType = cleanText(body.packageType || body.paquete || body.nombrePaquete, 160);
  const packageId = cleanText(body.packageId || body.paqueteId, 100);
  const quantity = Math.max(1, Math.min(99, Number(body.quantity || body.cantidad || 1)));
  const product = productId ? await Product.findOne({ productId }).lean() : null;
  const selectedPackage = product?.packages?.find(item => item.active !== false && (
    (packageId && item.packageId === packageId) ||
    (!packageId && packageType && item.name?.trim().toLowerCase() === packageType.toLowerCase())
  ));

  if (product?.soldOut || selectedPackage?.soldOut || (selectedPackage?.stock >= 0 && selectedPackage.stock < quantity)) return { error: 'Producto o paquete agotado.' };
  if (!selectedPackage || !Number.isFinite(Number(selectedPackage.priceBs)) || Number(selectedPackage.priceBs) <= 0) {
    if (allowClientAmount) {
      const amount = Number(body.amountBs ?? body.montoEsperado ?? body.monto ?? 0);
      return Number.isFinite(amount) && amount > 0 ? { amountBs: amount, source: 'client_override', quantity } : null;
    }
    return null;
  }

  const subtotal = Number(selectedPackage.priceBs) * quantity;
  let discount = 0;
  const couponCode = cleanText(body.couponCode || body.cupon, 40).toUpperCase();
  let referralCode = '';
  if (couponCode) {
    const creator = await MiniCreator.findOne({ code: couponCode, status: 'active' }).select('_id code').lean();
    if (creator) {
      referralCode = creator.code;
      discount = subtotal * 0.02;
    } else {
      const now = new Date();
      const coupon = await Coupon.findOne({ code: couponCode, active: true }).lean();
      const couponValid = coupon &&
        (!coupon.startsAt || coupon.startsAt <= now) &&
        (!coupon.expiresAt || coupon.expiresAt >= now) &&
        (!coupon.usageLimit || coupon.usageLimit === 0 || coupon.usedCount < coupon.usageLimit) &&
        (!coupon.productIds?.length || coupon.productIds.includes(productId));
      if (!couponValid) return { error: 'El cupón ya no es válido para este pedido.' };
      discount = subtotal * (coupon.discountPercent / 100);
    }
  }
  return { amountBs: Math.max(0, Number((subtotal - discount).toFixed(2))), source: 'catalog', quantity, product, selectedPackage, couponCode: referralCode ? '' : couponCode, referralCode, discountBs: Number(discount.toFixed(2)) };
}

// Email syntax only; this does not verify ownership or a Supercell account.
function validSupercellEmail(value) {
  return typeof value === 'string' && value.length <= 254 &&
    /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/.test(value);
}
async function normalizeOrderProduct(fields) {
  if (!fields.productId) return 'Falta el identificador del producto.';
  const product = await Product.findOne({ productId: fields.productId }).lean();
  if (!product) return 'Producto no encontrado en el catálogo.';
  fields.productName = product.name;
  fields.category = product.category;
  if (['clash-of-clans', 'clash-royale', 'clashofclans', 'clashroyale'].includes(fields.productId) && !validSupercellEmail(fields.email)) {
    return 'Indica un correo válido para Supercell ID.';
  }
  return null;
}

function orderFieldsFromBody(body, user, ip, receiptImage = '') {
  const email = cleanEmail(body.email || body.identifier || user?.email || '');
  return {
    orderId: makeOrderId(),
    userId: user?._id || null,
    identifier: email,
    email,
    phone: cleanText(body.telefono || body.phone, 30),
    productId: cleanText(body.productId || body.productoId, 100),
    productName: cleanText(body.productName || body.nombreProducto || body.producto, 160),
    category: cleanText(body.category || body.categoria, 80),
    uidFreeFire: String(body.productId || body.productoId || '').toLowerCase() === 'roblox' ? '' : cleanText(body.uidFreeFire || body.uid || body.idJugador, 30),
    playerName: String(body.productId || body.productoId || '').toLowerCase() === 'roblox' ? '' : cleanText(body.playerName || body.nombreJugador, 100),
    packageId: cleanText(body.packageId || body.paqueteId, 100),
    packageType: cleanText(body.packageType || body.paquete || body.nombrePaquete, 160),
    quantity: Math.max(1, Math.min(99, Number(body.quantity || body.cantidad || 1))),
    amountBs: Math.max(0, Number(body.amountBs ?? body.montoEsperado ?? body.monto ?? 0)),
    discountBs: Math.max(0, Number(body.discountBs || 0)),
    couponCode: cleanText(body.couponCode || body.cupon, 40).toUpperCase(),
    reference: cleanText(body.reference || body.referencia, 6),
    receiptImage,
    paymentVerified: false,
    status: 'Pendiente',
    ipAddress: ip,
    createdAt: new Date(),
    updatedAt: new Date()
  };
}


async function applyMiniCreatorAttribution(fields, body) {
  const code = cleanText(body?.referralCode || body?.creatorCode || body?.miniCreatorCode || body?.couponCode || body?.cupon || '', 32).toUpperCase();
  if (!/^[A-Z0-9]{4,8}$/.test(code)) return;
  const creator = await MiniCreator.findOne({ code, status: 'active' }).select('_id code').lean();
  if (!creator) return;
  fields.referralCode = creator.code;
  fields.referralCreatorId = creator._id;
}

app.post('/api/pedidos', paymentLimiter, optionalAuth, async (req, res) => {
  try {
    const receipt = getReceipt(req);
    const fields = orderFieldsFromBody(req.body || {}, req.user, req.clientIp, receipt);
    const productStatus = fields.productId ? await Product.findOne({ productId: fields.productId }).select('maintenance maintenanceMessage').lean() : null;
    if (fields.productId === 'roblox') {
      const product = await Product.findOne({ productId: 'roblox' }).lean();
      const pkg = product?.packages?.find(p => (fields.packageId && p.packageId === fields.packageId) || (!fields.packageId && p.name === fields.packageType));
      if (!product || !pkg || product.soldOut || pkg.soldOut || pkg.active === false || (pkg.stock >= 0 && pkg.stock < fields.quantity)) return res.status(409).json({ success: false, error: 'Paquete agotado.' });
    }
    if (productStatus?.maintenance) return res.status(423).json({ success: false, maintenance: true, error: productStatus.maintenanceMessage || 'Este juego está temporalmente en mantenimiento.' });
    if (!fields.email || !validEmail(fields.email)) return res.status(400).json({ success: false, error: 'Debes indicar un correo válido.' });
    if (!fields.productId && !fields.productName) return res.status(400).json({ success: false, error: 'Falta identificar el producto.' });
    if (!fields.packageType) return res.status(400).json({ success: false, error: 'Falta seleccionar el paquete.' });
    if (!(fields.amountBs > 0)) return res.status(400).json({ success: false, error: 'El monto del pedido no es válido.' });
    if (req.user && fields.email !== req.user.email) return res.status(403).json({ success: false, error: 'El correo del pedido debe coincidir con tu sesión.' });
    const pricing = await resolveAuthoritativePaymentAmount(req.body || {});
    if (pricing?.error) return res.status(400).json({ success: false, error: pricing.error });
    if (pricing?.source === 'catalog') {
      if (Math.abs(fields.amountBs - pricing.amountBs) > 0.01) return res.status(400).json({ success: false, error: 'El monto del pedido no coincide con el precio oficial.' });
      fields.amountBs = pricing.amountBs;
      fields.discountBs = pricing.discountBs || 0;
      fields.couponCode = pricing.couponCode || '';
    }
    const productError = await normalizeOrderProduct(fields);
    if (productError) return res.status(400).json({ success: false, ok: false, error: productError, mensaje: productError });
    await applyMiniCreatorAttribution(fields, req.body || {});
    const order = await Order.create(fields);
    const pushToken = await createOrderPushToken(order);
    await sendAdminPush('Nuevo pedido en STRIX', `${order.orderId} · ${order.productName || order.productId} · Bs ${Number(order.amountBs || 0).toFixed(2)}`, '/admin.html?pedido=' + encodeURIComponent(order.orderId), 'pedido-' + order.orderId);
    res.status(201).json({ success: true, orderId: order.orderId, pushToken, message: 'Pedido recibido y enviado a revisión.', order });
  } catch (err) {
    console.error('[Pedidos] Error creando pedido:', err.message);
    res.status(500).json({ success: false, error: 'No se pudo guardar el pedido.' });
  }
});

// Pedidos de prueba: solo admin; nunca pasan por el proveedor de pago ni generan puntos.
app.post('/api/admin/test/pedidos', ...adminOnly, async (req, res) => {
  try {
    const productId = cleanText(req.body?.productId, 100);
    const productName = cleanText(req.body?.productName, 160);
    const packageType = cleanText(req.body?.packageType, 160);
    const quantity = Math.max(1, Math.min(99, Number(req.body?.quantity || 1)));
    const email = cleanEmail(req.body?.email);
    if (!productId || !packageType) return res.status(400).json({ success: false, error: 'Selecciona un juego y un paquete.' });
    if (email && !validEmail(email)) return res.status(400).json({ success: false, error: 'El correo no es válido.' });
    const order = await Order.create({
      orderId: makeOrderId(), userId: null, identifier: email, email,
      phone: cleanText(req.body?.phone, 30), productId, productName,
      category: cleanText(req.body?.category || 'games', 80),
      uidFreeFire: cleanText(req.body?.uidFreeFire || req.body?.uid, 30),
      playerName: cleanText(req.body?.playerName, 100),
      packageType, quantity, amountBs: 0, discountBs: 0, couponCode: '',
      reference: '', receiptImage: '', paymentVerified: false, isTest: true,
      status: 'Pendiente', paymentMethod: 'PRUEBA — sin pago',
      ipAddress: String(req.clientIp || '').slice(0, 64),
      createdAt: new Date(), updatedAt: new Date()
    });
    res.status(201).json({ success: true, orderId: order.orderId, order, message: 'Pedido de prueba guardado. No se realizó ningún cobro.' });
  } catch (err) {
    console.error('[Prueba pedido]', err.message);
    res.status(500).json({ success: false, error: 'No se pudo guardar el pedido de prueba.' });
  }
});

app.post('/api/verificar-pago', paymentVerifyLimiter, optionalAuth, upload.single('comprobante'), async (req, res) => {
  try {
    if (!PAGO_MOVIL_SCRIPT_URL) return res.status(503).json({ ok: false, success: false, retryable: true, mensaje: 'La verificación automática no está disponible en este momento.' });
    const body = req.body || {};
    const requestedProductId = cleanText(body.productId || body.productoId, 100);
    const productStatus = requestedProductId ? await Product.findOne({ productId: requestedProductId }).select('maintenance maintenanceMessage').lean() : null;
    if (productStatus?.maintenance) return res.status(423).json({ ok: false, success: false, maintenance: true, mensaje: productStatus.maintenanceMessage || 'Este juego está temporalmente en mantenimiento.' });
    const referenceRaw = String(body.referencia || body.reference || '').replace(/\D/g, '');
    const reference = referenceRaw.slice(-6);
    const amountString = String(body.montoEsperado || body.amountBs || body.monto || '').trim();
    const amountBsSent = Number(amountString.replace(',', '.'));
    if (!/^\d{6}$/.test(reference) || !Number.isFinite(amountBsSent) || amountBsSent <= 0) {
      return res.status(400).json({ ok: false, success: false, mensaje: 'Indica los últimos seis dígitos de la referencia y un monto válido.' });
    }
    const pricing = await resolveAuthoritativePaymentAmount(body);
    if (pricing?.error) return res.status(400).json({ ok: false, success: false, mensaje: pricing.error });
    if (pricing?.error) return res.status(409).json({ success: false, error: pricing.error, mensaje: pricing.error });
    if (!pricing) return res.status(409).json({ ok: false, success: false, mensaje: 'El precio de este paquete aún no está configurado en el catálogo seguro de STRIX. El administrador debe registrar su precio en Bs antes de aceptar verificaciones automáticas.' });
    const amountBs = Number(pricing.amountBs.toFixed(2));
    if (Math.abs(amountBsSent - amountBs) > 0.01) {
      return res.status(400).json({ ok: false, success: false, mensaje: `El monto no coincide con el precio oficial del paquete. Total esperado: Bs ${amountBs.toFixed(2)}.` });
    }
    const alreadyUsed = await PaymentReference.findOne({ reference }).lean();
    if (alreadyUsed) return res.status(409).json({ ok: false, success: false, mensaje: 'Esta referencia ya fue utilizada.' });

    const verifyUrl = new URL(PAGO_MOVIL_SCRIPT_URL);
    verifyUrl.searchParams.set('ref', reference);
    verifyUrl.searchParams.set('monto', amountString);
    const response = await fetch(verifyUrl, { signal: AbortSignal.timeout(15000), redirect: 'follow' });
    if (!response.ok) return res.status(502).json({ ok: false, success: false, retryable: true, mensaje: 'El verificador de Pago Móvil no respondió correctamente.' });
    let providerData;
    try { providerData = await response.json(); }
    catch (_) { return res.status(502).json({ ok: false, success: false, mensaje: 'El verificador devolvió una respuesta no válida.' }); }
    if (providerData?.ok !== true) {
      return res.status(200).json({ ok: false, success: false, retryable: true, mensaje: cleanText(providerData?.mensaje || providerData?.message || 'Todavía no se encontró el pago. Seguimos buscando.', 250), provider: providerData });
    }

    const receipt = getReceipt(req);
    const fields = orderFieldsFromBody({ ...body, packageId: pricing.selectedPackage?.packageId || body.packageId, reference, amountBs, quantity: pricing.quantity, discountBs: pricing.discountBs || 0 }, req.user, req.clientIp, receipt);
    if (!fields.email || !validEmail(fields.email)) return res.status(400).json({ ok: false, success: false, mensaje: 'Debes indicar un correo válido.' });
    if (!fields.productId && !fields.productName) return res.status(400).json({ ok: false, success: false, mensaje: 'Falta identificar el producto.' });
    if (!fields.packageType) return res.status(400).json({ ok: false, success: false, mensaje: 'Falta seleccionar el paquete.' });
    if (req.user && fields.email !== req.user.email && !['clash-of-clans','discord-nitro','discord-basic'].includes(fields.productId)) return res.status(403).json({ ok: false, success: false, mensaje: 'El correo debe coincidir con tu sesión.' });

    fields.paymentVerified = true;
    fields.paymentVerificationStatus = 'verified';
    if (pricing.source === 'catalog') {
      fields.couponCode = pricing.couponCode || '';
      fields.discountBs = pricing.discountBs || 0;
    }
    fields.paymentVerification = { provider: 'Google Apps Script', verifiedAt: new Date(), response: providerData };
    const productError = await normalizeOrderProduct(fields);
    if (productError) return res.status(400).json({ success: false, ok: false, error: productError, mensaje: productError });
    await applyMiniCreatorAttribution(fields, body);
    const order = await Order.create(fields);
    const pushToken = await createOrderPushToken(order);
    await sendAdminPush('Pago confirmado automáticamente', `${order.orderId} · ${order.productName || order.productId} · Bs ${Number(order.amountBs || 0).toFixed(2)}`, '/admin.html?pedido=' + encodeURIComponent(order.orderId), 'pago-' + order.orderId);
    try {
      await PaymentReference.create({ reference, amountBs, orderId: order.orderId, phone: fields.phone, providerResponse: providerData });
    } catch (duplicateErr) {
      await Order.findByIdAndDelete(order._id);
      if (duplicateErr.code === 11000) return res.status(409).json({ ok: false, success: false, mensaje: 'Esta referencia acaba de ser registrada por otro pedido.' });
      throw duplicateErr;
    }
    if (pricing.couponCode) {
      const now = new Date();
      const couponUpdate = await Coupon.findOneAndUpdate({
        code: pricing.couponCode, active: true,
        $and: [
          { $or: [{ startsAt: null }, { startsAt: { $lte: now } }] },
          { $or: [{ expiresAt: null }, { expiresAt: { $gte: now } }] },
          { $or: [{ usageLimit: 0 }, { $expr: { $lt: ['$usedCount', '$usageLimit'] } }] },
          { $or: [{ productIds: { $size: 0 } }, { productIds: fields.productId }] }
        ]
      }, { $inc: { usedCount: 1 } }, { new: true });
      if (!couponUpdate) console.warn(`[Cupón] El pago ${order.orderId} fue confirmado, pero no se pudo contabilizar el uso del cupón ${pricing.couponCode}. Revisar desde el panel.`);
    }
    console.log(`[Pago Móvil] Pago verificado. Pedido ${order.orderId}; referencia ${reference}; monto Bs ${amountBs}.`);
    res.json({ ok: true, success: true, mensaje: 'Pago verificado. Tu pedido fue enviado a STRIX.', orderId: order.orderId, pushToken, order });
  } catch (err) {
    if (err instanceof multer.MulterError) return res.status(400).json({ ok: false, success: false, mensaje: 'El comprobante supera el tamaño permitido de 5 MB.' });
    console.error('[Pago Móvil] Error:', err.message);
    res.status(500).json({ ok: false, success: false, mensaje: 'No se pudo completar la verificación del pago.' });
  }
});


/* Si la búsqueda automática agota sus 30 segundos, guardar el pedido para revisión humana. */
app.post('/api/pedidos/revision-manual', manualReviewLimiter, optionalAuth, upload.single('comprobante'), async (req, res) => {
  try {
    const body = req.body || {};
    const fields = orderFieldsFromBody(body, req.user, req.clientIp, getReceipt(req));
    if (!fields.email || !validEmail(fields.email)) return res.status(400).json({ success: false, error: 'Debes indicar un correo válido.' });
    if (!fields.productId && !fields.productName) return res.status(400).json({ success: false, error: 'Falta identificar el producto.' });
    if (!fields.packageType) return res.status(400).json({ success: false, error: 'Falta seleccionar el paquete.' });
    if (!(fields.amountBs > 0)) return res.status(400).json({ success: false, error: 'El monto del pedido no es válido.' });
    if (!fields.receiptImage) return res.status(400).json({ success: false, error: 'Adjunta el comprobante para que el equipo pueda revisar el pago.' });
    if (!/^\d{6}$/.test(fields.reference)) return res.status(400).json({ success: false, error: 'La referencia debe contener seis dígitos.' });
    if (req.user && fields.email !== req.user.email && !['clash-of-clans','discord-nitro','discord-basic'].includes(fields.productId)) return res.status(403).json({ success: false, error: 'El correo debe coincidir con tu sesión.' });
    const pricing = await resolveAuthoritativePaymentAmount(body);
    if (pricing?.error) return res.status(400).json({ success: false, error: pricing.error });
    if (pricing?.source === 'catalog') {
      if (Math.abs(fields.amountBs - pricing.amountBs) > 0.01) return res.status(400).json({ success: false, error: 'El monto del pedido no coincide con el precio oficial.' });
      fields.amountBs = pricing.amountBs;
      fields.discountBs = pricing.discountBs || 0;
      fields.couponCode = pricing.couponCode || '';
    }
    const productStatus = fields.productId ? await Product.findOne({ productId: fields.productId }).select('maintenance maintenanceMessage').lean() : null;
    if (productStatus?.maintenance) return res.status(423).json({ success: false, maintenance: true, error: productStatus.maintenanceMessage || 'Este juego está temporalmente en mantenimiento.' });
    const verifiedReference = await PaymentReference.findOne({ reference: fields.reference }).lean();
    if (verifiedReference) return res.status(409).json({ success: false, error: 'Esta referencia ya fue utilizada en otro pedido.' });
    const existing = await Order.findOne({ reference: fields.reference, manualReview: true, email: fields.email }).sort({ createdAt: -1 });
    if (existing) {
      if (existing.status === 'Pendiente' && existing.reviewEmailDelivery?.status !== 'sent') {
        await sendManualReviewEmail(existing).catch(err => console.error('[Email revisión]', existing.orderId, err.message));
      }
      const pushToken = await createOrderPushToken(existing);
      return res.status(200).json({ success: true, manualReview: true, orderId: existing.orderId, pushToken, order: existing, reused: true });
    }
    fields.manualReview = true;
    fields.manualReviewReason = 'No se encontró coincidencia durante los 30 segundos de verificación automática.';
    fields.paymentVerificationStatus = 'manual_review';
    fields.paymentVerified = false;
    fields.status = 'Pendiente';
    fields.paymentMethod = 'Pago Móvil — revisión manual';
    const productError = await normalizeOrderProduct(fields);
    if (productError) return res.status(400).json({ success: false, ok: false, error: productError, mensaje: productError });
    await applyMiniCreatorAttribution(fields, body);
    const order = await Order.create(fields);
    const pushToken = await createOrderPushToken(order);
    await sendManualReviewEmail(order);
    await sendAdminPush('Pedido requiere revisión manual', `${order.orderId} · ${order.productName || order.productId} · Bs ${Number(order.amountBs || 0).toFixed(2)}`, '/admin.html?pedido=' + encodeURIComponent(order.orderId), 'revision-' + order.orderId);
    console.log(`[Pago Móvil] Pedido ${order.orderId} enviado a revisión manual; referencia ${fields.reference}.`);
    res.status(201).json({ success: true, manualReview: true, orderId: order.orderId, pushToken, order, message: 'Pedido guardado para revisión manual.' });
  } catch (err) {
    if (err instanceof multer.MulterError) return res.status(400).json({ success: false, error: 'El comprobante supera el tamaño permitido de 5 MB.' });
    console.error('[Revisión manual] Error:', err.message);
    res.status(500).json({ success: false, error: 'No se pudo guardar el pedido para revisión manual.' });
  }
});

app.get(['/api/pedidos', '/api/compras'], requireAuth, async (req, res) => {
  try {
    const query = { $or: [{ userId: req.user._id }, { identifier: req.user.email }] };
    if (req.query.orderId) query.orderId = cleanText(req.query.orderId, 60);
    const orders = await Order.find(query).sort({ createdAt: -1 }).limit(100).lean();
    res.json({ success: true, compras: orders, orders });
  } catch (err) { res.status(500).json({ success: false, error: 'Error al consultar compras.' }); }
});

// -----------------------------------------------------------------------------
// EMAIL DE PEDIDO COMPLETADO (Resend). Si faltan variables, el pedido se guarda
// normalmente y el panel puede reintentar el envío cuando se configure el correo.
// -----------------------------------------------------------------------------
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
async function sendManualReviewEmail(order) {
  const staleSendingBefore = new Date(Date.now() - 5 * 60 * 1000);
  const claim = await Order.updateOne(
    {
      _id: order._id,
      $or: [
        { 'reviewEmailDelivery.status': { $nin: ['sent', 'sending'] } },
        { 'reviewEmailDelivery.status': 'sending', 'reviewEmailDelivery.lastAttemptAt': { $lt: staleSendingBefore } }
      ]
    },
    { $set: { 'reviewEmailDelivery.status': 'sending', 'reviewEmailDelivery.lastAttemptAt': new Date(), 'reviewEmailDelivery.lastError': '' } }
  );
  if (!claim.modifiedCount) return;
  const e = value => escapeHtml(String(value ?? '—'));
  const productId = String(order.productId || '').trim().toLowerCase();
  const isRoblox = productId === 'roblox';
  const isPlayStation = productId === 'playstation';
  const isSteam = productId === 'steam';
  const isXbox = productId === 'xbox';
  const isNintendo = productId === 'nintendo';
  const isEneba = productId === 'eneba';
  const isDiscord = productId === 'discord-nitro' || productId === 'discord-basic';
  const isClashOfClans = productId === 'clash-of-clans' || productId === 'clashofclans';
  const rows = [
    ...(isClashOfClans ? [
      ['Producto', order.productName || 'Clash of Clans'],
      ['Paquete', order.packageType],
      ['Cantidad', order.quantity || 1],
      ['Correo del Supercell ID', order.email],
      ['Teléfono de contacto', order.phone]
    ] : (isPlayStation || isSteam || isXbox || isNintendo || isEneba || isDiscord) ? [
      ['Producto', order.productName || (isSteam ? 'Steam Gift Cards' : isXbox ? 'Xbox Gift Cards' : isNintendo ? 'Nintendo Gift Cards' : isEneba ? 'Eneba Gift Cards' : 'PlayStation Gift Cards')],
      [isDiscord ? 'Producto digital' : isSteam ? 'Saldo Steam / denominación' : isXbox ? 'Saldo Xbox / denominación' : isNintendo ? 'Saldo Nintendo / denominación' : isEneba ? 'Saldo Eneba / denominación' : 'Gift Card / denominación', order.packageType],
      ['Cantidad', order.quantity || 1]
    ] : isRoblox ? [
      ['Producto', order.productName || 'Roblox'],
      ['Paquete', order.packageType]
    ] : [
      ['Nombre del jugador', order.playerName],
      ['ID del jugador', order.uidFreeFire || order.playerId || order.uid]
    ]),
    ['ID del pedido', order.orderId],
    ...(!isClashOfClans ? [['Correo', order.email]] : []),
    ['Monto', 'Bs ' + Number(order.amountBs || 0).toFixed(2)],
    ['Referencia', order.reference]
  ].map(([label,value]) => isPlayStation || isClashOfClans || isSteam || isXbox || isNintendo || isEneba || isDiscord
    ? '<tr><td colspan="2" style="padding:12px 14px;border-bottom:1px solid #293029;background:#151b15;width:100%;box-sizing:border-box"><div style="font-size:11px;letter-spacing:.7px;text-transform:uppercase;color:#9ca895;margin-bottom:5px">'+label+'</div><div style="font-size:14px;line-height:1.5;color:#fff;font-weight:bold;text-align:left;overflow-wrap:anywhere;word-break:break-word;white-space:normal;max-width:100%">'+e(value)+'</div></td></tr>'
    : '<tr><td style="padding:9px 0;color:#b8c0b4">'+label+'</td><td style="padding:9px 0;text-align:right;color:#fff;font-weight:bold">'+e(value)+'</td></tr>').join('');
  const emailTitle = isClashOfClans ? 'Tu pedido de Clash of Clans está en revisión' : isPlayStation ? 'Tu Gift Card PlayStation está en revisión'  : isSteam ? 'Tu saldo Steam está en revisión' : isXbox ? 'Tu Gift Card Xbox está en revisión' : isNintendo ? 'Tu Gift Card Nintendo está en revisión' : isEneba ? 'Tu Gift Card Eneba está en revisión' : isDiscord ? 'Tu producto Discord está en revisión' : 'Tu pedido está en revisión';
  const emailIntro = isClashOfClans
    ? 'Recibimos tu compra de Clash of Clans. No pudimos validar el pago automáticamente, así que nuestro equipo revisará tu comprobante. Te enviaremos una actualización cuando el pedido sea procesado.'
    : isPlayStation
      ? 'Recibimos tu compra de Gift Card PlayStation. No pudimos validar el pago automáticamente, así que nuestro equipo revisará tu comprobante. Te enviaremos otro correo cuando tu Gift Card esté lista.'
      : isSteam
        ? 'Recibimos tu compra de saldo Steam. No pudimos validar el pago automáticamente, así que nuestro equipo revisará tu comprobante. Te enviaremos otro correo cuando el saldo esté listo.'
        : isXbox
          ? 'Recibimos tu compra de Gift Card Xbox. No pudimos validar el pago automáticamente, así que nuestro equipo revisará tu comprobante. Te enviaremos otro correo cuando tu Gift Card esté lista.'
          : isNintendo
             ? 'Recibimos tu compra de Gift Card Nintendo. No pudimos validar el pago automáticamente, así que nuestro equipo revisará tu comprobante. Te enviaremos otro correo cuando tu Gift Card esté lista.'
             : isEneba
               ? 'Recibimos tu compra de Gift Card Eneba. No pudimos validar el pago automáticamente, así que nuestro equipo revisará tu comprobante. Te enviaremos otro correo cuando tu código esté listo.'
               : 'No pudimos validar tu pago automáticamente. Nuestro equipo revisará tu comprobante lo antes posible. Te enviaremos otro correo cuando se complete tu pedido.';
  const emailSubject = isClashOfClans
    ? 'Clash of Clans '+order.orderId+' en revisión | STRIX STORE'
    : isPlayStation
      ? 'Gift Card PlayStation '+order.orderId+' en revisión | STRIX STORE'
      : isSteam
        ? 'Steam Wallet '+order.orderId+' en revisión | STRIX STORE'
        : isXbox
          ? 'Xbox Gift Card '+order.orderId+' en revisión | STRIX STORE'
          : isNintendo
             ? 'Nintendo Gift Card '+order.orderId+' en revisión | STRIX STORE'
             : isEneba
               ? 'Eneba Gift Card '+order.orderId+' en revisión | STRIX STORE'
               : 'Pedido '+order.orderId+' en revisión | STRIX STORE';
  const playStationHeader = isPlayStation ? '<div style="text-align:center;margin:4px 0 18px"><i class="fa-brands fa-playstation" style="font-size:38px;color:#c6ff00;line-height:1"></i><div style="margin-top:8px;font-size:12px;letter-spacing:1.5px;color:#c6ff00;font-weight:bold">PLAYSTATION GIFT CARDS</div></div>' : '';
  const steamHeader = isSteam ? '<div style="text-align:center;margin:4px 0 18px"><img src="https://strixstore.com/images/giftcards/steam.png" alt="Steam" width="92" height="92" style="display:block;width:92px;height:92px;max-width:100%;object-fit:contain;margin:0 auto 10px"><div style="font-size:12px;letter-spacing:1.5px;color:#c6ff00;font-weight:bold">STEAM WALLET</div></div>' : '';
  const xboxHeader = isXbox ? '<div style="text-align:center;margin:4px 0 18px"><img src="https://strixstore.com/images/giftcards/xbox.png" alt="Xbox" width="92" height="92" style="display:block;width:92px;height:92px;max-width:100%;object-fit:contain;margin:0 auto 10px"><div style="font-size:12px;letter-spacing:1.5px;color:#c6ff00;font-weight:bold">XBOX GIFT CARDS</div></div>' : '';
  const nintendoHeader = isNintendo ? '<div style="text-align:center;margin:4px 0 18px"><img src="https://strixstore.com/images/giftcards/nintendo.png" alt="Nintendo" width="92" height="92" style="display:block;width:92px;height:92px;max-width:100%;object-fit:contain;margin:0 auto 10px"><div style="font-size:12px;letter-spacing:1.5px;color:#c6ff00;font-weight:bold">NINTENDO GIFT CARDS</div></div>' : '';
  const enebaHeader = isEneba ? '<div style="text-align:center;margin:4px 0 18px"><img src="https://strixstore.com/images/giftcards/eneba.png" alt="Eneba" width="92" height="92" style="display:block;width:92px;height:92px;max-width:100%;object-fit:contain;margin:0 auto 10px"><div style="font-size:12px;letter-spacing:1.5px;color:#c6ff00;font-weight:bold">ENEBA GIFT CARDS</div></div>' : '';
  const discordHeader = isDiscord ? '<div style="text-align:center;margin:4px 0 18px"><div style="font-size:42px;color:#c6ff00;line-height:1"><i class=\"fa-brands fa-discord\"></i></div><div style=\"margin-top:8px;font-size:12px;letter-spacing:1.5px;color:#c6ff00;font-weight:bold\">DISCORD DIGITAL</div></div>' : '';
  const clashHeader = isClashOfClans ? '<div style="text-align:center;margin:4px 0 18px"><img src="https://strixstore.com/images/games/clash-of-clans.png" alt="Clash of Clans" width="92" height="92" style="display:block;width:92px;height:92px;max-width:100%;object-fit:contain;margin:0 auto 10px"><div style="font-size:12px;letter-spacing:1.5px;color:#c6ff00;font-weight:bold">CLASH OF CLANS</div></div>' : '';
  const detailsTable = '<table role="presentation" cellpadding="0" cellspacing="0" style="table-layout:fixed;width:100%;max-width:100%;border-collapse:separate;border-spacing:0;border:1px solid #293029;border-radius:12px;overflow:hidden;box-sizing:border-box">'+rows+'</table>';
  const html = brandedEmail(emailTitle, clashHeader+playStationHeader+steamHeader+xboxHeader+nintendoHeader+enebaHeader+discordHeader+'<p style="color:#b8c0b4;line-height:1.7;margin:0 0 20px;overflow-wrap:anywhere">'+emailIntro+'</p>'+detailsTable+'<p style="color:#b8c0b4;line-height:1.6;margin-top:20px">Gracias por confiar en STRIX STORE.</p><p style="text-align:center;margin:22px 0 0"><a style="color:#c6ff00;text-decoration:none" href="https://strixstore.com">strixstore.com</a></p>', {centerLogo:isPlayStation||isClashOfClans||isSteam||isXbox||isNintendo,playstationIcon:isPlayStation});
  try {
    await sendTransactionalEmail({to:order.email,subject:emailSubject,html});
    await Order.updateOne({ _id: order._id }, { $set: { 'reviewEmailDelivery.status': 'sent', 'reviewEmailDelivery.sentAt': new Date(), 'reviewEmailDelivery.lastError': '' } });
  } catch(err) {
    await Order.updateOne({ _id: order._id }, { $set: { 'reviewEmailDelivery.status': 'error', 'reviewEmailDelivery.lastError': cleanText(err.message, 400) } });
    console.error('[Email revisión]', order.orderId, err.message);
  }
}

async function sendOrderCompletedEmail(order) {
  if (!RESEND_API_KEY || !EMAIL_FROM || !order.email) {
    await Order.updateOne({ _id: order._id }, { $set: { 'emailDelivery.status': 'not_configured', 'emailDelivery.lastError': 'Configura RESEND_API_KEY y EMAIL_FROM.' } });
    return { sent: false, reason: 'not_configured' };
  }
  const logo = EMAIL_LOGO_URL ? `<img src="${escapeHtml(EMAIL_LOGO_URL)}" alt="STRIX" style="max-width:150px;max-height:55px;object-fit:contain">` : '<strong style="font-size:26px;letter-spacing:2px;color:#fff">STRI<span style="color:#c6ff00">X</span></strong>';
  const html = `<!doctype html><html><body style="margin:0;background:#090b09;color:#f4f6f1;font-family:Arial,sans-serif;padding:32px 12px"><div style="max-width:560px;margin:auto;background:#111511;border:1px solid #293029;border-radius:16px;overflow:hidden"><div style="padding:28px 28px 18px">${logo}</div><div style="height:3px;background:#c6ff00"></div><div style="padding:30px 28px"><h1 style="font-size:23px;margin:0 0 12px">¡Tu pedido fue procesado exitosamente!</h1><p style="color:#b8c0b4;line-height:1.6">Gracias por comprar en STRIX Store. Tu pedido ha sido marcado como completado.</p><div style="background:#090c09;border:1px solid #2b3429;border-radius:12px;padding:18px;margin:22px 0"><p style="margin:5px 0;color:#bbc4b6">Pedido: <strong style="color:#fff">${escapeHtml(order.orderId)}</strong></p><p style="margin:5px 0;color:#bbc4b6">Producto: <strong style="color:#fff">${escapeHtml(order.productName || order.category || 'Producto digital')}</strong></p><p style="margin:5px 0;color:#bbc4b6">Paquete: <strong style="color:#fff">${escapeHtml(order.packageType)}</strong></p><p style="margin:5px 0;color:#bbc4b6">Total: <strong style="color:#c6ff00">Bs ${Number(order.amountBs || 0).toLocaleString('es-VE')}</strong></p></div><p style="color:#b8c0b4;line-height:1.6">Agradecemos tu confianza. ¡Esperamos verte de nuevo!</p><p style="margin-top:28px;font-weight:bold">STRIX Store</p></div></div></body></html>`;
  try {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: EMAIL_FROM, to: [order.email], subject: 'Tu pedido STRIX fue completado', html }),
      signal: AbortSignal.timeout(15000)
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.message || `Resend respondió ${response.status}`);
    await Order.updateOne({ _id: order._id }, { $set: { 'emailDelivery.status': 'sent', 'emailDelivery.sentAt': new Date(), 'emailDelivery.lastError': '' } });
    return { sent: true };
  } catch (err) {
    await Order.updateOne({ _id: order._id }, { $set: { 'emailDelivery.status': 'error', 'emailDelivery.lastError': cleanText(err.message, 400) } });
    console.error('[Email] No se pudo enviar el correo:', err.message);
    return { sent: false, reason: err.message };
  }
}

// Actualización transaccional: evita duplicar puntos si se marca completado más de una vez.
app.get('/api/admin/pedidos', ...adminOnly, async (req, res) => {
  const orders = await Order.find().sort({ createdAt: -1 }).limit(500).lean();
  res.json(orders);
});
app.put('/api/admin/pedidos/:id', ...adminOnly, async (req, res) => {
  const status = cleanText(req.body?.status, 30);
  if (!['Completado', 'Cancelado', 'Pendiente'].includes(status)) return res.status(400).json({ success: false, error: 'Estado no válido.' });
  if (!validObjectId(req.params.id)) return res.status(400).json({ success: false, error: 'ID de pedido no válido.' });
  const session = await mongoose.startSession();
  let updatedOrder = null;
  let newlyCompleted = false;
  try {
    await session.withTransaction(async () => {
      const order = await Order.findById(req.params.id).session(session);
      if (!order) throw Object.assign(new Error('Pedido no encontrado.'), { statusCode: 404 });
      const previousStatus = order.status;
      if (status === 'Completado' && order.manualReview && order.reference && !order.paymentVerified) {
        const usedReference = await PaymentReference.findOne({ reference: order.reference }).session(session).lean();
        if (usedReference && usedReference.orderId !== order.orderId) throw Object.assign(new Error('Esta referencia ya fue registrada en otro pedido.'), { statusCode: 409 });
        if (!usedReference) await PaymentReference.create([{ reference: order.reference, amountBs: order.amountBs, orderId: order.orderId, phone: order.phone, providerResponse: { source: 'admin_manual_review' } }], { session });
        order.paymentVerified = true;
        order.paymentVerificationStatus = 'manual_verified';
        order.paymentVerification = { provider: 'Admin STRIX — revisión manual', verifiedAt: new Date() };
        order.manualReviewReason = 'Pago comprobado manualmente por un administrador.';
      }
      if (status === 'Completado' && !order.isTest && !order.stockDeducted && order.productId === 'roblox') {
        const product = await Product.findOne({ productId: 'roblox' }).session(session);
        const pkg = product?.packages?.find(p => (order.packageId && p.packageId === order.packageId) || (!order.packageId && p.name === order.packageType));
        if (!product || !pkg) throw Object.assign(new Error('Paquete de Roblox no encontrado.'), { statusCode: 409 });
        const qty = Math.max(1, Number(order.quantity || 1));
        if (pkg.stock >= 0) {
          if (pkg.stock < qty) throw Object.assign(new Error('Stock insuficiente para entregar este pedido.'), { statusCode: 409 });
          pkg.stock -= qty;
          await product.save({ session });
        }
        order.stockDeducted = true;
      }
      order.status = status;
      order.updatedAt = new Date();
      if (status === 'Completado' && previousStatus !== 'Completado') {
        newlyCompleted = true;
        const email = cleanEmail(order.identifier || order.email);
        if (!order.isTest && email) await UserAuth.updateOne({ email }, { $inc: { totalCompras: 1 } }, { session });
        if (!order.isTest && !order.pointsAwarded && order.amountBs > 0 && email) {
          // La recompensa se configura individualmente en cada paquete del catálogo.
          const rewardProduct = await Product.findOne({ productId: order.productId }).session(session);
          const rewardPackage = rewardProduct?.packages?.find(p =>
            (order.packageId && p.packageId === order.packageId) ||
            (!order.packageId && p.name === order.packageType)
          );
          const configuredPoints = rewardPackage?.pointsPerPurchase ?? 1;
          const points = Number.isFinite(Number(configuredPoints)) ? Math.max(0, Math.floor(Number(configuredPoints))) : 1;
          const user = await UserAuth.findOne({ email }).session(session);
          if (user && points > 0) {
            user.points = Math.max(0, Number(user.points || 0)) + points;
            await user.save({ session });
            await PointsLedger.create([{ userId: user._id, email, amount: points, type: 'purchase', description: `Puntos por el pedido ${order.orderId}`, orderId: order.orderId }], { session });
          }
          order.pointsAwarded = true;
        }
      }
      await order.save({ session });
      updatedOrder = order.toObject();
    });
  } catch (err) {
    if (err.statusCode === 404) return res.status(404).json({ success: false, error: err.message });
    if (err.statusCode === 409) return res.status(409).json({ success: false, error: err.message });
    console.error('[Admin orders] Error:', err.message);
    return res.status(500).json({ success: false, error: 'No se pudo actualizar el pedido.' });
  } finally { await session.endSession(); }
  if (newlyCompleted && updatedOrder && !updatedOrder.isTest) {
    await sendOrderCompletedEmail(updatedOrder);
    await sendCustomerOrderPush(updatedOrder);
    await sendAdminPush('Pedido completado', `${updatedOrder.orderId} · ${updatedOrder.productName || updatedOrder.productId}`, '/admin.html?pedido=' + encodeURIComponent(updatedOrder.orderId), 'completado-' + updatedOrder.orderId);
  }
  const fresh = await Order.findById(req.params.id).lean();
  res.json({ success: true, message: 'Pedido actualizado.', updatedOrder: fresh });
});
app.delete('/api/admin/pedidos/:id', ...adminOnly, async (req, res) => {
  if (!validObjectId(req.params.id)) return res.status(400).json({ success: false, error: 'ID no válido.' });
  const deleted = await Order.findByIdAndDelete(req.params.id);
  if (!deleted) return res.status(404).json({ success: false, error: 'Pedido no encontrado.' });
  res.json({ success: true, message: 'Pedido eliminado.' });
});
app.post('/api/admin/pedidos/:id/reintentar-correo', ...adminOnly, async (req, res) => {
  if (!validObjectId(req.params.id)) return res.status(400).json({ success: false, error: 'ID no válido.' });
  const order = await Order.findById(req.params.id);
  if (!order) return res.status(404).json({ success: false, error: 'Pedido no encontrado.' });
  if (order.status !== 'Completado') return res.status(400).json({ success: false, error: 'El pedido debe estar completado.' });
  const result = await sendOrderCompletedEmail(order);
  res.json({ success: result.sent, emailDelivery: (await Order.findById(order._id).lean()).emailDelivery, error: result.reason || null });
});

// -----------------------------------------------------------------------------
// STRIX POINTS - saldo, movimientos, ajustes y reglas por producto
// -----------------------------------------------------------------------------
app.get('/api/points/me', requireAuth, async (req, res) => {
  const movements = await PointsLedger.find({ userId: req.user._id }).sort({ createdAt: -1 }).limit(100).lean();
  res.json({ success: true, points: req.user.points || 0, movements });
});
app.get('/api/strix-points', requireAuth, async (req, res) => {
  const movements = await PointsLedger.find({ userId: req.user._id }).sort({ createdAt: -1 }).limit(100).lean();
  res.json({ success: true, points: req.user.points || 0, movements });
});
app.get('/api/points/rewards', async (req, res) => {
  const rewards = await PointsReward.find({ active: true }).sort({ pointsCost: 1 }).lean();
  res.json({ success: true, rewards });
});
app.get('/api/points/redemptions', requireAuth, async (req, res) => {
  const redemptions = await PointsRedemption.find({ userId: req.user._id }).sort({ createdAt: -1 }).limit(100).lean();
  res.json({ success: true, redemptions });
});
app.post('/api/points/redeem/:rewardId', requireAuth, async (req, res) => {
  const session = await mongoose.startSession();
  let redemption = null;
  try {
    await session.withTransaction(async () => {
      const reward = await PointsReward.findOne({ rewardId: cleanText(req.params.rewardId, 100), active: true }).session(session);
      if (!reward) throw Object.assign(new Error('La recompensa no está disponible.'), { statusCode: 404 });
      const user = await UserAuth.findById(req.user._id).session(session);
      if (!user || user.points < reward.pointsCost) throw Object.assign(new Error('No tienes puntos suficientes.'), { statusCode: 400 });
      if (reward.stock === 0) throw Object.assign(new Error('La recompensa está agotada.'), { statusCode: 409 });
      user.points -= reward.pointsCost;
      await user.save({ session });
      if (reward.stock >= 0) { reward.stock -= 1; await reward.save({ session }); }
      const redemptionCode = `STRIX-R-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
      redemption = (await PointsRedemption.create([{ redemptionCode, rewardId: reward.rewardId, rewardName: reward.name, userId: user._id, email: user.email, pointsSpent: reward.pointsCost }], { session }))[0];
      await PointsLedger.create([{ userId: user._id, email: user.email, amount: -reward.pointsCost, type: 'redeem', description: `Canje: ${reward.name}`, orderId: '' }], { session });
    });
  } catch (err) { return res.status(err.statusCode || 500).json({ success: false, error: err.message || 'No se pudo completar el canje.' }); }
  finally { await session.endSession(); }
  res.json({ success: true, redemption });
});
app.get('/api/admin/points/redemptions', ...adminOnly, async (req, res) => {
  const redemptions = await PointsRedemption.find().sort({ createdAt: -1 }).limit(500).lean();
  res.json({ success: true, redemptions });
});
app.patch('/api/admin/points/redemptions/:id', ...adminOnly, async (req, res) => {
  if (!validObjectId(req.params.id)) return res.status(400).json({ success: false, error: 'ID no válido.' });
  const status = cleanText(req.body?.status, 30);
  if (!['Pendiente', 'Entregado', 'Cancelado'].includes(status)) return res.status(400).json({ success: false, error: 'Estado no válido.' });
  const updated = await PointsRedemption.findByIdAndUpdate(req.params.id, { $set: { status, updatedAt: new Date() } }, { new: true });
  if (!updated) return res.status(404).json({ success: false, error: 'Canje no encontrado.' });
  res.json({ success: true, redemption: updated });
});
app.get('/api/admin/points/rewards', ...adminOnly, async (req, res) => {
  const rewards = await PointsReward.find().sort({ createdAt: -1 }).lean();
  res.json({ success: true, rewards });
});
app.post('/api/admin/points/rewards', ...adminOnly, async (req, res) => {
  const rewardId = cleanText(req.body?.rewardId || `reward-${crypto.randomBytes(4).toString('hex')}`, 100);
  const name = cleanText(req.body?.name, 140);
  const pointsCost = Number(req.body?.pointsCost);
  if (!name || !Number.isInteger(pointsCost) || pointsCost < 1) return res.status(400).json({ success: false, error: 'Nombre o coste de puntos no válido.' });
  const reward = await PointsReward.create({ ...req.body, rewardId, name, pointsCost });
  res.status(201).json({ success: true, reward });
});
app.put('/api/admin/points/rewards/:rewardId', ...adminOnly, async (req, res) => {
  const allowed = ['name', 'description', 'pointsCost', 'type', 'stock', 'active'];
  const updates = {};
  for (const key of allowed) if (req.body?.[key] !== undefined) updates[key] = req.body[key];
  updates.updatedAt = new Date();
  const reward = await PointsReward.findOneAndUpdate({ rewardId: cleanText(req.params.rewardId, 100) }, { $set: updates }, { new: true, runValidators: true });
  if (!reward) return res.status(404).json({ success: false, error: 'Recompensa no encontrada.' });
  res.json({ success: true, reward });
});
app.delete('/api/admin/points/rewards/:rewardId', ...adminOnly, async (req, res) => {
  const deleted = await PointsReward.findOneAndDelete({ rewardId: cleanText(req.params.rewardId, 100) });
  if (!deleted) return res.status(404).json({ success: false, error: 'Recompensa no encontrada.' });
  res.json({ success: true });
});
app.get('/api/admin/points/users', ...adminOnly, async (req, res) => {
  const users = await UserAuth.find().select('nombre email points totalCompras createdAt').sort({ points: -1 }).limit(300).lean();
  res.json({ success: true, users });
});
app.post('/api/admin/points/adjust', ...adminOnly, async (req, res) => {
  const email = cleanEmail(req.body?.email);
  const amount = Math.trunc(Number(req.body?.amount));
  const description = cleanText(req.body?.description || 'Ajuste administrativo', 200);
  if (!validEmail(email) || !Number.isInteger(amount) || amount === 0 || Math.abs(amount) > 100000) return res.status(400).json({ success: false, error: 'Datos de ajuste no válidos.' });
  const session = await mongoose.startSession();
  let user;
  try {
    await session.withTransaction(async () => {
      user = await UserAuth.findOne({ email }).session(session);
      if (!user) throw Object.assign(new Error('Usuario no encontrado.'), { statusCode: 404 });
      if (user.points + amount < 0) throw Object.assign(new Error('El saldo no puede quedar negativo.'), { statusCode: 400 });
      user.points += amount;
      await user.save({ session });
      await PointsLedger.create([{ userId: user._id, email, amount, type: 'adjustment', description }], { session });
    });
  } catch (err) { return res.status(err.statusCode || 500).json({ success: false, error: err.message }); }
  finally { await session.endSession(); }
  res.json({ success: true, points: user.points });
});
app.put('/api/admin/points/rules/:productId', ...adminOnly, async (req, res) => {
  const rate = Number(req.body?.pointsPer100Bs);
  if (!Number.isFinite(rate) || rate < 0 || rate > 1000) return res.status(400).json({ success: false, error: 'La tasa de puntos no es válida.' });
  const product = await Product.findOneAndUpdate({ productId: cleanText(req.params.productId, 100) }, { $set: { pointsPer100Bs: rate, updatedAt: new Date() } }, { new: true });
  if (!product) return res.status(404).json({ success: false, error: 'Producto no encontrado en el catálogo.' });
  res.json({ success: true, productId: product.productId, pointsPer100Bs: rate });
});

// Favoritos del usuario: se guardan en MongoDB, no en localStorage.
app.get('/api/favoritos', requireAuth, async (req, res) => {
  res.json({ success: true, favorites: req.user.favoriteProductIds || [] });
});
app.post('/api/favoritos/:productId', requireAuth, async (req, res) => {
  const productId = cleanText(req.params.productId, 100);
  if (!productId) return res.status(400).json({ success: false, error: 'Producto no válido.' });
  const exists = (req.user.favoriteProductIds || []).includes(productId);
  if (!exists) req.user.favoriteProductIds.push(productId);
  await req.user.save();
  res.json({ success: true, favorites: req.user.favoriteProductIds });
});
app.delete('/api/favoritos/:productId', requireAuth, async (req, res) => {
  req.user.favoriteProductIds = (req.user.favoriteProductIds || []).filter(id => id !== cleanText(req.params.productId, 100));
  await req.user.save();
  res.json({ success: true, favorites: req.user.favoriteProductIds });
});

// -----------------------------------------------------------------------------
// COMENTARIOS / VALORACIONES. Una reseña por usuario y producto, solo con compra completada.
// -----------------------------------------------------------------------------
app.get('/api/productos/:productId/comentarios', async (req, res) => {
  const productId = cleanText(req.params.productId, 100);
  const reviews = await Review.find({ productId }).sort({ createdAt: -1 }).limit(100).lean();
  const average = reviews.length ? reviews.reduce((sum, item) => sum + item.rating, 0) / reviews.length : 0;
  res.json({ success: true, comments: reviews, reviews, average: Number(average.toFixed(2)), count: reviews.length });
});
app.get('/api/comentarios', async (req, res) => {
  const productId = cleanText(req.query.productId, 100);
  if (!productId) return res.status(400).json({ success: false, error: 'Falta productId.' });
  const reviews = await Review.find({ productId }).sort({ createdAt: -1 }).limit(100).lean();
  res.json({ success: true, comments: reviews, reviews });
});
app.post('/api/productos/:productId/comentarios', requireAuth, async (req, res) => {
  const productId = cleanText(req.params.productId, 100);
  const rating = Number(req.body?.rating || req.body?.stars);
  const comment = cleanText(req.body?.comment || req.body?.text, 1200);
  if (!productId || !Number.isInteger(rating) || rating < 1 || rating > 5 || comment.length < 3) return res.status(400).json({ success: false, error: 'Escribe un comentario y selecciona de 1 a 5 estrellas.' });
  const purchased = await Order.exists({ userId: req.user._id, productId, status: 'Completado' });
  if (!purchased) return res.status(403).json({ success: false, error: 'Debes tener una compra completada de este producto para comentarlo.' });
  try {
    const review = await Review.create({ productId, userId: req.user._id, userName: req.user.nombre, avatarUrl: req.user.foto || '', rating, comment });
    res.status(201).json({ success: true, review });
  } catch (err) {
    if (err.code === 11000) return res.status(409).json({ success: false, error: 'Ya publicaste una valoración para este producto.' });
    throw err;
  }
});
app.post('/api/admin/test/comentarios', ...adminOnly, async (req, res) => {
  const productId = cleanText(req.body?.productId, 100);
  const userName = cleanText(req.body?.userName || 'Cliente de prueba', 100);
  const rating = Number(req.body?.rating);
  const comment = cleanText(req.body?.comment, 1200);
  if (!productId || !Number.isInteger(rating) || rating < 1 || rating > 5 || comment.length < 3) {
    return res.status(400).json({ success: false, error: 'Selecciona el juego, una valoración y escribe al menos 3 caracteres.' });
  }
  try {
    const review = await Review.create({
      productId, userId: new mongoose.Types.ObjectId(), userName,
      avatarUrl: '', rating, comment, isTest: true
    });
    res.status(201).json({ success: true, review, message: 'Comentario de prueba publicado.' });
  } catch (err) {
    console.error('[Prueba comentario]', err.message);
    res.status(500).json({ success: false, error: 'No se pudo publicar el comentario de prueba.' });
  }
});

app.delete('/api/admin/comentarios/:id', ...adminOnly, async (req, res) => {
  if (!validObjectId(req.params.id)) return res.status(400).json({ success: false, error: 'ID no válido.' });
  await Review.findByIdAndDelete(req.params.id);
  res.json({ success: true });
});
app.get('/api/admin/comentarios', ...adminOnly, async (req, res) => {
  const reviews = await Review.find().sort({ createdAt: -1 }).limit(300).lean();
  res.json({ success: true, reviews });
});

// -----------------------------------------------------------------------------
// CATÁLOGO Y MANTENIMIENTO: el panel admin puede gestionar la ficha de cada producto.
// -----------------------------------------------------------------------------
app.get('/api/catalogo', async (req, res) => {
  // Nitro y Basic son opciones internas de la ficha Discord, no tarjetas independientes del catálogo.
  const products = await Product.find({
    active: true,
    productId: { $nin: ['discord-nitro', 'discord-basic'] }
  }).sort({ popular: -1, name: 1 }).lean();

  const discordOptions = await Product.find({
    productId: { $in: ['discord-nitro', 'discord-basic'] }
  }).lean();
  if (discordOptions.length) {
    const nitro = discordOptions.find(item => item.productId === 'discord-nitro') || discordOptions[0];
    const visibleDiscord = {
      ...nitro,
      productId: 'discord',
      name: 'Discord',
      category: 'giftcards',
      image: 'images/giftcards/discord-nitro.webp',
      // El catálogo calcula "Desde" con el paquete activo más económico entre Nitro y Basic.
      packages: discordOptions
        .filter(item => item.active !== false && item.maintenance !== true)
        .flatMap(item => Array.isArray(item.packages) ? item.packages.filter(pkg => pkg && pkg.active !== false) : []),
      active: discordOptions.some(item => item.active !== false),
      maintenance: discordOptions.every(item => item.maintenance === true),
      showStock: discordOptions.some(item => item.showStock === true),
      soldOut: discordOptions.every(item => item.soldOut === true)
    };
    if (visibleDiscord.active) products.push(visibleDiscord);
  }

  products.sort((a, b) => Number(Boolean(b.popular)) - Number(Boolean(a.popular)) || String(a.name || '').localeCompare(String(b.name || '')));
  res.set('Cache-Control', 'no-store, max-age=0');
  res.json({ success: true, products });
});

// El cliente envía heartbeat; la IP siempre procede de la conexión vista por el servidor.
app.post('/api/visitors/ping',visitorPingLimiter,async(req,res)=>{
  const sessionId=String(req.body?.sessionId||'').trim();
  if(!/^[a-zA-Z0-9-]{20,80}$/.test(sessionId))return res.status(400).json({success:false,error:'Identificador de sesión no válido.'});
  const rawPath=String(req.body?.path||'/').slice(0,300);
  const path=(rawPath.startsWith('/')?rawPath:'/').split('?')[0].split('#')[0].slice(0,180)||'/';
  const title=cleanText(req.body?.title||'STRIX Store',100)||'STRIX Store';
  const ua=String(req.headers['user-agent']||'').toLowerCase();
  const device=/ipad|tablet|kindle|silk/.test(ua)?'Tablet':/mobile|iphone|ipod|android/.test(ua)?'Móvil':'PC';
  const now=new Date(),ip=String(req.clientIp||req.ip||'unknown').replace(/^::ffff:/,'').slice(0,64);
  await VisitorSession.findOneAndUpdate({sessionId},{
    $set:{ip,path,title,device,lastSeen:now},$setOnInsert:{sessionId,startedAt:now}
  },{upsert:true,new:true,setDefaultsOnInsert:true});
  res.set('Cache-Control','no-store');
  res.json({success:true});
});

app.get('/api/admin/visitors',...adminOnly,async(req,res)=>{
  const now=Date.now(),cutoff=new Date(now-90000);
  const sessions=await VisitorSession.find({lastSeen:{$gte:cutoff}}).sort({lastSeen:-1}).limit(500).lean();
  const visitors=sessions.map(v=>({
    ip:v.ip,path:v.path,title:v.title,device:v.device,startedAt:v.startedAt,lastSeen:v.lastSeen,
    durationSeconds:Math.max(0,Math.floor((now-new Date(v.startedAt||v.lastSeen).getTime())/1000))
  }));
  res.set('Cache-Control','no-store');
  res.json({success:true,count:visitors.length,visitors});
});
app.get('/api/admin/catalogo', ...adminOnly, async (req, res) => {
  const allProducts = await Product.find().lean();
  const discordOptions = allProducts.filter(product => ['discord-nitro', 'discord-basic'].includes(product.productId));
  const products = allProducts.filter(product => !['discord-nitro', 'discord-basic'].includes(product.productId));
  if (discordOptions.length) {
    const nitro = discordOptions.find(product => product.productId === 'discord-nitro');
    const basic = discordOptions.find(product => product.productId === 'discord-basic');
    const parent = nitro || basic;
    const childPackages = [];
    for (const item of [nitro, basic].filter(Boolean)) {
      const saved = Array.isArray(item.packages) ? item.packages : [];
      for (const pkg of saved) childPackages.push({
        ...pkg,
        packageId: item.productId,
        name: item.productId === 'discord-nitro' ? 'Discord Nitro' : 'Discord Basic',
        description: pkg.description || item.description || '',
        active: pkg.active !== false && item.active !== false,
        image: pkg.image || item.image
      });
    }
    products.push({
      ...parent,
      productId: 'discord',
      name: 'Discord',
      category: 'giftcards',
      image: 'images/giftcards/discord.svg',
      active: discordOptions.some(item => item.active !== false),
      maintenance: discordOptions.every(item => item.maintenance === true),
      showStock: discordOptions.some(item => item.showStock === true),
      soldOut: discordOptions.every(item => item.soldOut === true),
      packages: childPackages
    });
  }
  products.sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
  res.set('Cache-Control', 'no-store');
  res.json({ success: true, products });
});
app.post('/api/admin/catalogo', ...adminOnly, async (req, res) => {
  const productId = cleanText(req.body?.productId, 100).toLowerCase();
  const name = cleanText(req.body?.name, 160);
  if (!productId || !name) return res.status(400).json({ success: false, error: 'productId y name son obligatorios.' });
  const product = await Product.create({ ...req.body, productId, name, updatedAt: new Date() });
  res.status(201).json({ success: true, product });
});
app.put('/api/admin/catalogo/:productId', ...adminOnly, async (req, res) => {
  const requestedId = cleanText(req.params.productId, 100);
  if (requestedId === 'discord') {
    const allowedCommon = ['description', 'category', 'rating', 'sales', 'popular', 'showStock', 'soldOut'];
    const commonUpdates = {};
    for (const key of allowedCommon) if (req.body?.[key] !== undefined) commonUpdates[key] = req.body[key];
    commonUpdates.updatedAt = new Date();
    const packages = Array.isArray(req.body?.packages) ? req.body.packages : [];
    const required = ['discord-nitro', 'discord-basic'];
    const ids = new Set(packages.map(pkg => String(pkg?.packageId || '')));
    if (!required.every(id => ids.has(id))) {
      return res.status(400).json({ success: false, error: 'La lista debe conservar Discord Nitro y Discord Basic.' });
    }
    const updated = [];
    for (const productId of required) {
      const pkg = packages.find(item => String(item?.packageId) === productId);
      const current = await Product.findOne({ productId }).lean();
      if (!current) return res.status(404).json({ success: false, error: 'No se encontró ' + productId + '.' });
      const previousPackage = (Array.isArray(current.packages) ? current.packages : [])[0] || {};
      const packageData = {
        ...pkg,
        packageId: productId,
        image: previousPackage.image || (productId === 'discord-nitro' ? 'images/packages/discord/Discord-nitro.webp' : 'images/packages/discord/Discord-nitro-basic.webp')
      };
      const changes = {
        ...commonUpdates,
        name: cleanText(pkg.name, 160) || (productId === 'discord-nitro' ? 'Discord Nitro' : 'Discord Basic'),
        image: current.image,
        active: req.body?.active !== false && pkg.active !== false,
        maintenance: req.body?.maintenance === true,
        packages: [packageData],
        updatedAt: new Date()
      };
      const saved = await Product.findOneAndUpdate({ productId }, { $set: changes }, { new: true, runValidators: true });
      updated.push(saved);
    }
    return res.json({ success: true, product: { productId: 'discord', name: 'Discord', image: 'images/giftcards/discord.svg', packages, options: updated } });
  }
  const allowed = ['name', 'description', 'category', 'image', 'coverImage', 'rating', 'sales', 'popular', 'active', 'maintenance', 'maintenanceMessage', 'pointsPerPurchase', 'packages', 'soldOut', 'showStock'];
  const updates = {};
  for (const key of allowed) if (req.body?.[key] !== undefined) updates[key] = req.body[key];
  updates.updatedAt = new Date();
  const product = await Product.findOneAndUpdate({ productId: requestedId }, { $set: updates }, { new: true, runValidators: true });
  if (!product) return res.status(404).json({ success: false, error: 'Producto no encontrado.' });
  res.json({ success: true, product });
});
app.delete('/api/admin/catalogo/:productId', ...adminOnly, async (req, res) => {
  const requestedId = cleanText(req.params.productId, 100);
  if (requestedId === 'discord') {
    const result = await Product.deleteMany({ productId: { $in: ['discord-nitro', 'discord-basic'] } });
    if (!result.deletedCount) return res.status(404).json({ success: false, error: 'Discord no se encontró en el catálogo.' });
    return res.json({ success: true, deletedCount: result.deletedCount });
  }
  const product = await Product.findOneAndDelete({ productId: requestedId });
  if (!product) return res.status(404).json({ success: false, error: 'Producto no encontrado.' });
  res.json({ success: true });
});

// Mantiene compatibilidad con las rutas de estado de juegos del backend anterior.
app.get('/api/games-status', async (req, res) => {
  const products = await Product.find({ category: 'games', active: true }).select('productId maintenance').lean();
  const status = {};
  products.forEach(product => { status[product.productId] = !!product.maintenance; });
  res.set('Cache-Control', 'no-store');
  res.json({ success: true, status });
});
app.get('/api/admin/games-status', ...adminOnly, async (req, res) => {
  const products = await Product.find({ category: 'games' }).sort({ name: 1 }).lean();
  const games = products.map(product => ({
    gameId: product.productId, name: product.name, maintenance: !!product.maintenance,
    maintenanceMessage: product.maintenanceMessage || 'Estamos realizando tareas de mantenimiento. Volveremos pronto.'
  }));
  res.set('Cache-Control', 'no-store');
  res.json({ success: true, games });
});
app.put('/api/admin/games-status/:gameId', ...adminOnly, async (req, res) => {
  const gameId = cleanText(req.params.gameId, 100);
  const maintenance = req.body?.maintenance === true;
  const maintenanceMessage = cleanText(req.body?.maintenanceMessage || 'Estamos realizando tareas de mantenimiento. Volveremos pronto.', 500);
  const product = await Product.findOneAndUpdate({ productId: gameId, category: 'games' }, {
    $set: { maintenance, maintenanceMessage, updatedAt: new Date() }
  }, { new: true, runValidators: true });
  if (!product) return res.status(404).json({ success: false, error: 'Juego no encontrado en el catálogo.' });
  await GameStatus.findOneAndUpdate({ gameId }, {
    $set: { name: product.name, maintenance, updatedAt: new Date() }, $setOnInsert: { gameId }
  }, { upsert: true, new: true, setDefaultsOnInsert: true });
  res.set('Cache-Control', 'no-store');
  res.json({ success: true, game: { gameId, name: product.name, maintenance, maintenanceMessage } });
});

// -----------------------------------------------------------------------------
// CUPONES
// -----------------------------------------------------------------------------
app.post('/api/cupones/validar', async (req, res) => {
  const code = cleanText(req.body?.code, 40).toUpperCase();
  const hasAmount = req.body?.amountBs !== undefined && req.body?.amountBs !== null && req.body?.amountBs !== '';
  const amountBs = hasAmount ? Number(req.body.amountBs) : null;
  const productId = cleanText(req.body?.productId, 100);
  if (!code || !productId || (hasAmount && (!Number.isFinite(amountBs) || amountBs <= 0))) return res.status(400).json({ success: false, error: 'Código, producto o monto no válido.' });
  const creator = await MiniCreator.findOne({ code, status: 'active' }).select('_id code').lean();
  if (creator) {
    const discountPercent = 2;
    const discountBs = hasAmount ? Math.round(amountBs * discountPercent) / 100 : null;
    return res.json({ success: true, valid: true, code: creator.code, type: 'mini_creator', discountPercent, discountBs, totalBs: hasAmount ? Math.max(0, amountBs - discountBs) : null });
  }
  const coupon = await Coupon.findOne({ code, active: true }).lean();
  const now = new Date();
  if (!coupon || (coupon.startsAt && coupon.startsAt > now) || (coupon.expiresAt && coupon.expiresAt < now) || (coupon.usageLimit > 0 && coupon.usedCount >= coupon.usageLimit) || (coupon.productIds.length && !coupon.productIds.includes(productId))) {
    return res.status(404).json({ success: false, valid: false, error: 'Cupón no válido o vencido.' });
  }
  const discountBs = hasAmount ? Math.round(amountBs * coupon.discountPercent) / 100 : null;
  res.json({ success: true, valid: true, code, type: 'coupon', discountPercent: coupon.discountPercent, discountBs, totalBs: hasAmount ? Math.max(0, amountBs - discountBs) : null });
});
app.get('/api/admin/cupones', ...adminOnly, async (req, res) => {
  const coupons = await Coupon.find().sort({ createdAt: -1 }).lean();
  res.json({ success: true, coupons });
});
app.post('/api/admin/cupones', ...adminOnly, async (req, res) => {
  const code = cleanText(req.body?.code, 40).toUpperCase();
  const discountPercent = Number(req.body?.discountPercent);
  if (!code || !Number.isFinite(discountPercent) || discountPercent < 1 || discountPercent > 100) return res.status(400).json({ success: false, error: 'Código o descuento no válido.' });
  const coupon = await Coupon.create({ ...req.body, code, discountPercent });
  res.status(201).json({ success: true, coupon });
});
app.put('/api/admin/cupones/:id', ...adminOnly, async (req, res) => {
  if (!validObjectId(req.params.id)) return res.status(400).json({ success: false, error: 'ID no válido.' });
  const allowed = ['discountPercent', 'active', 'usageLimit', 'expiresAt', 'startsAt', 'productIds'];
  const updates = {};
  for (const key of allowed) if (req.body?.[key] !== undefined) updates[key] = req.body[key];
  const coupon = await Coupon.findByIdAndUpdate(req.params.id, { $set: updates }, { new: true, runValidators: true });
  if (!coupon) return res.status(404).json({ success: false, error: 'Cupón no encontrado.' });
  res.json({ success: true, coupon });
});
app.delete('/api/admin/cupones/:id', ...adminOnly, async (req, res) => {
  if (!validObjectId(req.params.id)) return res.status(400).json({ success: false, error: 'ID no válido.' });
  await Coupon.findByIdAndDelete(req.params.id);
  res.json({ success: true });
});

// -----------------------------------------------------------------------------
// CÓDIGOS DE CANJE - rutas compatibles con el backend anterior.
// -----------------------------------------------------------------------------
app.post('/api/redeem/verificar', async (req, res) => {
  const code = cleanText(req.body?.code, 80).toUpperCase();
  if (!code) return res.status(400).json({ success: false, message: 'Falta el código.' });
  const doc = await RedeemCode.findOne({ code }).lean();
  if (!doc) return res.status(404).json({ success: false, message: 'El código no existe.' });
  if (doc.used) return res.status(409).json({ success: false, message: 'El código ya fue utilizado.' });
  res.json({ success: true, game: doc.game, packageType: doc.packageType });
});
app.post('/api/redeem/canjear', optionalAuth, async (req, res) => {
  const code = cleanText(req.body?.code, 80).toUpperCase();
  const uid = cleanText(req.body?.uid, 30);
  if (!code) return res.status(400).json({ success: false, message: 'Falta el código.' });
  const doc = await RedeemCode.findOne({ code }).lean();
  if (!doc) return res.status(404).json({ success: false, message: 'El código no existe.' });
  if (doc.used) return res.status(409).json({ success: false, message: 'El código ya fue utilizado.' });
  const isFreeFire = doc.game.toLowerCase() === 'free fire';
  if (isFreeFire && !/^\d{6,20}$/.test(uid)) return res.status(400).json({ success: false, message: 'UID no válido.' });
  if (isFreeFire) {
    const cooldown = await RedeemCooldown.findOne({ uid }).lean();
    if (cooldown) {
      const remaining = 60 * 60 * 1000 - (Date.now() - new Date(cooldown.lastRedeemTime).getTime());
      if (remaining > 0) return res.status(429).json({ success: false, message: `Debes esperar ${Math.ceil(remaining / 60000)} minuto(s) para volver a canjear con este UID.` });
    }
  }
  const userInfo = req.user ? req.user.nombre : cleanText(req.body?.playerName || req.body?.email || req.body?.phone || req.body?.contacto || 'Sin contacto', 160);
  const used = await RedeemCode.findOneAndUpdate({ code, used: false }, { $set: { used: true, usedByUid: isFreeFire ? uid : 'Giftcard Entregada', usedByName: isFreeFire ? userInfo : userInfo, usedByEmail: req.user?.email || cleanEmail(req.body?.email) } }, { new: true });
  if (!used) return res.status(409).json({ success: false, message: 'Este código acaba de ser canjeado por otra persona.' });
  if (isFreeFire) await RedeemCooldown.findOneAndUpdate({ uid }, { $set: { lastRedeemTime: new Date() } }, { upsert: true, new: true });
  res.json({ success: true, message: '¡Canje procesado exitosamente!' });
});
app.post('/api/admin/redeem/generar', ...adminOnly, async (req, res) => {
  const game = cleanText(req.body?.game, 100);
  const packageType = cleanText(req.body?.packageType, 160);
  if (!game || !packageType) return res.status(400).json({ success: false, error: 'Faltan datos.' });
  const code = `STRIX-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
  await RedeemCode.create({ code, game, packageType });
  res.json({ success: true, message: 'Código generado correctamente.', code });
});
app.get('/api/admin/redeem/todos', ...adminOnly, async (req, res) => {
  const codes = await RedeemCode.find().sort({ createdAt: -1 }).limit(1000).lean();
  const formatted = codes.map(c => ({ id: c._id, code: c.code, game: c.game, packageType: c.packageType, estado: c.used ? 'Canjeado' : 'Disponible', canjeadoPor: { uid: c.game === 'Free Fire' ? (c.usedByUid || 'Pendiente') : 'No aplica', playerName: c.usedByName || 'Pendiente' }, fechaCreacion: c.createdAt }));
  res.json({ success: true, codigos: formatted });
});
app.delete('/api/admin/redeem/:id', ...adminOnly, async (req, res) => {
  const param = cleanText(req.params.id, 100);
  let deleted = null;
  if (validObjectId(param)) deleted = await RedeemCode.findByIdAndDelete(param);
  if (!deleted) deleted = await RedeemCode.findOneAndDelete({ code: param.toUpperCase() });
  if (!deleted) return res.status(404).json({ success: false, error: 'Código no encontrado.' });
  res.json({ success: true, message: 'Código eliminado.' });
});

// -----------------------------------------------------------------------------
// REGISTROS DE UID E IPs BLOQUEADAS
// -----------------------------------------------------------------------------
app.get('/api/admin/verificaciones', ...adminOnly, async (req, res) => {
  const logs = await VerificationLog.find().sort({ createdAt: -1 }).limit(500).lean();
  res.json({ success: true, logs });
});
app.delete('/api/admin/verificaciones', ...adminOnly, async (req, res) => {
  const { ids, clearAll } = req.body || {};
  if (clearAll === true) { await VerificationLog.deleteMany({}); return res.json({ success: true, message: 'Registros eliminados.' }); }
  if (!Array.isArray(ids) || !ids.length || ids.length > 500 || ids.some(id => !validObjectId(id))) return res.status(400).json({ success: false, error: 'IDs no válidos.' });
  await VerificationLog.deleteMany({ _id: { $in: ids } });
  res.json({ success: true, message: 'Registros seleccionados eliminados.' });
});
app.post('/api/admin/bloquear-ip', ...adminOnly, async (req, res) => {
  const ip = cleanText(req.body?.ip, 64);
  if (!ip) return res.status(400).json({ success: false, error: 'Falta la IP.' });
  await BlockedIp.findOneAndUpdate({ ip }, { $set: { reason: cleanText(req.body?.reason || 'Bloqueado por administrador', 300), createdAt: new Date() } }, { upsert: true, new: true });
  res.json({ success: true, message: `IP ${ip} bloqueada.` });
});
app.get('/api/admin/ips-bloqueadas', ...adminOnly, async (req, res) => {
  const ips = await BlockedIp.find().sort({ createdAt: -1 }).lean();
  res.json({ success: true, ips });
});
app.delete('/api/admin/desbloquear-ip', ...adminOnly, async (req, res) => {
  const ip = cleanText(req.body?.ip, 64);
  if (!ip) return res.status(400).json({ success: false, error: 'Falta la IP.' });
  const deleted = await BlockedIp.findOneAndDelete({ ip });
  if (!deleted) return res.status(404).json({ success: false, error: 'La IP no está bloqueada.' });
  res.json({ success: true, message: `IP ${ip} desbloqueada.` });
});

// -----------------------------------------------------------------------------
// SOPORTE 24/7. Chats de invitado usan un token secreto devuelto al crearlos.
// Admin puede consultar todos los chats mediante su JWT.
// -----------------------------------------------------------------------------
function canAccessChat(req, chat) {
  if (req.user?.role === 'admin') return true;
  if (req.user && chat.userId && String(req.user._id) === String(chat.userId)) return true;
  const token = String(req.headers['x-chat-token'] || req.query.accessToken || req.body?.accessToken || '');
  return !!(token && chat.accessTokenHash && crypto.createHash('sha256').update(token).digest('hex') === chat.accessTokenHash);
}
app.post('/api/support/chat/init', optionalAuth, async (req, res) => {
  let chat = null;
  if (req.body?.chatId && validObjectId(req.body.chatId)) chat = await SupportChat.findById(req.body.chatId);
  if (chat && !canAccessChat(req, chat)) return res.status(403).json({ success: false, error: 'No tienes acceso a este chat.' });
  if (!chat) {
    const accessToken = crypto.randomBytes(32).toString('hex');
    const totalChats = await SupportChat.countDocuments();
    chat = await SupportChat.create({ chatNumber: totalChats + 1, userId: req.user?._id || null, userName: req.user?.nombre || cleanText(req.body?.userName || 'Cliente Anónimo', 100), userEmail: req.user?.email || cleanEmail(req.body?.userEmail), accessTokenHash: crypto.createHash('sha256').update(accessToken).digest('hex'), messages: [] });
    return res.json({ success: true, chatId: chat._id, chatNumber: chat.chatNumber, accessToken });
  }
  res.json({ success: true, chatId: chat._id, chatNumber: chat.chatNumber });
});
app.get('/api/support/chat/:id', optionalAuth, async (req, res) => {
  if (!validObjectId(req.params.id)) return res.status(400).json({ success: false, error: 'Chat no válido.' });
  const chat = await SupportChat.findById(req.params.id);
  if (!chat) return res.status(404).json({ success: false, error: 'Chat no encontrado.' });
  if (!canAccessChat(req, chat)) return res.status(403).json({ success: false, error: 'No tienes acceso a este chat.' });
  res.json({ success: true, messages: chat.messages, chatNumber: chat.chatNumber });
});
app.post('/api/support/chat/:id/send', optionalAuth, async (req, res) => {
  if (!validObjectId(req.params.id)) return res.status(400).json({ success: false, error: 'Chat no válido.' });
  const chat = await SupportChat.findById(req.params.id);
  if (!chat) return res.status(404).json({ success: false, error: 'Chat no encontrado.' });
  if (!canAccessChat(req, chat)) return res.status(403).json({ success: false, error: 'No tienes acceso a este chat.' });
  const text = cleanText(req.body?.text, 4000);
  const image = String(req.body?.image || '');
  if (!text && !image) return res.status(400).json({ success: false, error: 'El mensaje está vacío.' });
  if (image && image.length > 5 * 1024 * 1024) return res.status(400).json({ success: false, error: 'La imagen supera el tamaño permitido.' });
  chat.messages.push({ sender: req.user?.role === 'admin' ? 'admin' : 'user', text, image, quotedSender: cleanText(req.body?.quotedSender, 100), quotedText: cleanText(req.body?.quotedText, 500), status: 'sent', timestamp: new Date() });
  chat.lastActivity = new Date();
  await chat.save();
  res.json({ success: true, messageId: chat.messages[chat.messages.length - 1]._id });
});
app.post('/api/support/chat/:id/react', optionalAuth, async (req, res) => {
  const chat = await SupportChat.findById(req.params.id);
  if (!chat) return res.status(404).json({ success: false, error: 'Chat no encontrado.' });
  if (!canAccessChat(req, chat)) return res.status(403).json({ success: false, error: 'No tienes acceso a este chat.' });
  const message = chat.messages.id(req.body?.msgId);
  if (!message) return res.status(404).json({ success: false, error: 'Mensaje no encontrado.' });
  message.reaction = cleanText(req.body?.emoji, 12);
  chat.lastActivity = new Date();
  await chat.save();
  res.json({ success: true });
});
app.get('/api/admin/support/chats', ...adminOnly, async (req, res) => {
  const chats = await SupportChat.find().sort({ lastActivity: -1 }).limit(300).lean();
  res.json({ success: true, chats });
});
app.post('/api/support/chat/:id/admin-action', ...adminOnly, async (req, res) => {
  const chat = await SupportChat.findById(req.params.id);
  if (!chat) return res.status(404).json({ success: false, error: 'Chat no encontrado.' });
  const action = req.body?.action === 'join' ? 'join' : 'leave';
  chat.messages.push({ sender: 'system', text: action === 'join' ? 'Un administrador se unió al chat' : 'Un administrador salió del chat', timestamp: new Date() });
  chat.lastActivity = new Date();
  await chat.save();
  res.json({ success: true });
});
app.delete('/api/admin/support/chat/:id', ...adminOnly, async (req, res) => {
  if (!validObjectId(req.params.id)) return res.status(400).json({ success: false, error: 'ID no válido.' });
  await SupportChat.findByIdAndDelete(req.params.id);
  res.json({ success: true });
});


// CORREOS MANUALES / ENTREGAS DIGITALES (compatibles con el panel administrativo).
async function sendWithResend(type, data) {
  const to = cleanEmail(data?.email || data?.to);
  if (!validEmail(to)) throw new Error('Indica un correo de destino válido.');
  if (!RESEND_API_KEY || !EMAIL_FROM) throw new Error('Resend no está configurado.');
  const template = buildEmail(type, data);
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST', headers: { Authorization: `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: EMAIL_FROM, to: [to], subject: template.subject, html: template.html }),
    signal: AbortSignal.timeout(15000)
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.message || `Resend respondió ${response.status}`);
  await EmailHistory.create({ to, type, subject: template.subject, status: 'sent' });
  return { sent: true, id: result.id || null };
}
app.get('/api/admin/history', ...adminOnly, async (req, res) => {
  const history = await EmailHistory.find().sort({ createdAt: -1 }).limit(300).lean();
  res.json({ success: true, history });
});
app.post('/api/admin/send-manual', ...adminOnly, async (req, res) => {
  try {
    const type = cleanText(req.body?.type, 30);
    if (!['freefire', 'giftcard', 'subscription', 'generic'].includes(type)) return res.status(400).json({ success: false, error: 'Tipo de correo no válido.' });
    const result = await sendWithResend(type, req.body || {});
    res.json({ success: true, message: 'Correo enviado.', result });
  } catch (err) {
    try { await EmailHistory.create({ to: cleanEmail(req.body?.email || req.body?.to) || 'unknown', type: cleanText(req.body?.type, 30) || 'unknown', status: 'error', error: cleanText(err.message, 400) }); } catch (_) {}
    res.status(502).json({ success: false, error: err.message || 'No se pudo enviar el correo.' });
  }
});
app.post('/api/admin/deliver', ...adminOnly, async (req, res) => {
  try {
    const type = cleanText(req.body?.type, 30);
    if (!['freefire', 'giftcard', 'subscription', 'generic'].includes(type)) return res.status(400).json({ success: false, error: 'Tipo de entrega no válido.' });
    const result = await sendWithResend(type, req.body || {});
    res.json({ success: true, message: 'Entrega enviada al correo del cliente.', result });
  } catch (err) { res.status(502).json({ success: false, error: err.message || 'No se pudo completar la entrega.' }); }
});

// -----------------------------------------------------------------------------

// -----------------------------------------------------------------------------
// MINI CREADORES: solicitudes, códigos únicos y cupo máximo de ocho activos.
// -----------------------------------------------------------------------------
app.get('/api/mini-creadores/status', async (req, res) => {
  const activeCreators = await MiniCreator.countDocuments({ status: 'active' });
  res.set('Cache-Control', 'no-store');
  res.json({ success: true, activeCreators, maxCreators: 8, availableSlots: Math.max(0, 8 - activeCreators) });
});
app.get('/api/mini-creadores/me', requireAuth, async (req, res) => {
  const application = await MiniCreator.findOne({ userId: req.user._id }).lean();
  if (!application) return res.json({ success: true, application: null, activeCreators: await MiniCreator.countDocuments({ status: 'active' }) });
  if (!['active','removed'].includes(application.status)) return res.json({ success: true, application, activeCreators: await MiniCreator.countDocuments({ status: 'active' }) });
  const salesFilter = { referralCreatorId: application._id, status: 'Completado', isTest: { $ne: true } };
  const [orders, totals] = await Promise.all([
    Order.find(salesFilter).select('orderId productId productName amountBs createdAt').sort({ createdAt: -1 }).limit(200).lean(),
    Order.aggregate([
      { $match: salesFilter },
      { $group: { _id: null, completedOrders: { $sum: 1 }, totalSalesBs: { $sum: '$amountBs' } } }
    ])
  ]);
  const completedOrders = Number(totals[0]?.completedOrders || 0);
  const totalSalesBs = Number(totals[0]?.totalSalesBs || 0);
  const commissionRate = 0.02;
  const commissionBs = Number((totalSalesBs * commissionRate).toFixed(2));
  res.set('Cache-Control', 'no-store, max-age=0');
  res.json({
    success: true,
    application,
    metrics: { completedOrders, totalSalesBs, commissionRate, commissionBs },
    orders
  });
});
app.post('/api/mini-creadores/apply', requireAuth, async (req, res) => {
  const code = cleanText(req.body?.code, 32).toUpperCase();
  if (!/^[A-Z0-9]{4,8}$/.test(code)) return res.status(400).json({ success: false, error: 'El código debe tener entre 4 y 8 caracteres y contener solo letras y números.' });
  let application = await MiniCreator.findOne({ userId: req.user._id });
  if (application && ['pending','active','removed'].includes(application.status)) return res.status(409).json({ success: false, error: application.status === 'pending' ? 'Ya tienes una solicitud pendiente.' : application.status === 'active' ? 'Ya eres Mini Creador.' : 'Tu participación fue retirada. Contacta con STRIX si deseas volver al programa.' });
  if (await MiniCreator.countDocuments({ status: 'active' }) >= 8) return res.status(409).json({ success: false, error: 'El programa está completo por el momento. No estamos aceptando nuevas solicitudes.' });
  const occupied = await MiniCreator.findOne({ code, userId: { $ne: req.user._id } }).select('_id status').lean();
  if (occupied) return res.status(409).json({ success: false, error: 'Ese código ya está reservado o pertenece a otro creador. Elige uno diferente.' });
  try {
    if (!application) application = new MiniCreator({ userId: req.user._id });
    application.nombre = cleanText(req.user.nombre, 100);
    application.email = req.user.email;
    application.requestedCode = code;
    application.code = code;
    application.status = 'pending';
    application.createdAt = new Date();
    application.updatedAt = new Date();
    application.approvedAt = null;
    application.removedAt = null;
    await application.save();
    await sendAdminPush('Nueva solicitud Mini Creador', `${application.nombre} · ${code}`, '/admin.html', 'mini-creator-' + application._id);
    res.status(201).json({ success: true, message: '¡Tu solicitud para Mini Creador STRIX ha sido enviada! Estamos revisando tu solicitud. Te avisaremos cuando sea aprobada.', application });
  } catch (err) {
    if (err.code === 11000) return res.status(409).json({ success: false, error: 'Ese código ya está reservado. Elige otro.' });
    throw err;
  }
});
app.get('/api/admin/mini-creadores', ...adminOnly, async (req, res) => {
  const creators = await MiniCreator.find().sort({ createdAt: -1 }).lean();
  const ids = creators.map(c => c._id);
  const totals = ids.length ? await Order.aggregate([{ $match: { referralCreatorId: { $in: ids }, status: 'Completado', isTest: { $ne: true } } }, { $group: { _id: '$referralCreatorId', completedOrders: { $sum: 1 }, totalSalesBs: { $sum: '$amountBs' } } }]) : [];
  const byId = new Map(totals.map(x => [String(x._id), x]));
  res.json({ success: true, creators: creators.map(c => ({ ...c, ...(byId.get(String(c._id)) || { completedOrders: 0, totalSalesBs: 0 }) })) });
});
app.patch('/api/admin/mini-creadores/:id', ...adminOnly, async (req, res) => {
  if (!validObjectId(req.params.id)) return res.status(400).json({ success: false, error: 'Solicitud no válida.' });
  const action = cleanText(req.body?.action, 20);
  const creator = await MiniCreator.findById(req.params.id);
  if (!creator) return res.status(404).json({ success: false, error: 'Solicitud no encontrada.' });
  if (action === 'approve') {
    if (creator.status !== 'pending') return res.status(409).json({ success: false, error: 'La solicitud ya no está pendiente.' });
    let capacity;
    try { capacity = await MiniCreatorCapacity.findOneAndUpdate({ _id: 'global', activeCount: { $lt: 8 } }, { $inc: { activeCount: 1 } }, { new: true, upsert: true }); }
    catch (err) { if (err.code === 11000) return res.status(409).json({ success: false, error: 'Ya hay ocho Mini Creadores activos. Retira uno antes de aprobar otra solicitud.' }); throw err; }
    if (!capacity || capacity.activeCount > 8) return res.status(409).json({ success: false, error: 'Ya hay ocho Mini Creadores activos. Retira uno antes de aprobar otra solicitud.' });
    const approved = await MiniCreator.findOneAndUpdate({ _id: creator._id, status: 'pending' }, { $set: { status: 'active', approvedAt: new Date(), updatedAt: new Date() } }, { new: true });
    if (!approved) { await MiniCreatorCapacity.updateOne({ _id: 'global' }, { $inc: { activeCount: -1 } }); return res.status(409).json({ success: false, error: 'La solicitud ya no está pendiente.' }); }
    try {
      const emailBody = '<p style="color:#b8c0b4;line-height:1.7">¡Tu solicitud fue aprobada! Ya formas parte del programa Mini Creadores de STRIX. Tu código está activo y puedes comenzar a compartirlo.</p><div style="padding:16px;background:#090d09;border:1px solid #293329;border-radius:10px;text-align:center"><div style="font-size:10px;color:#9ca895;letter-spacing:1.5px">TU CÓDIGO</div><strong style="display:block;margin-top:8px;color:#c6ff00;font-size:24px;letter-spacing:2px">' + escapeHtml(approved.code) + '</strong></div><p style="color:#b8c0b4;line-height:1.7">Entra a tu panel para copiar tu enlace y consultar tus compras atribuidas: <a href="https://strixstore.com/mini-creadores/" style="color:#c6ff00">Mini Creadores STRIX</a>.</p>';
      await sendTransactionalEmail({ to: approved.email, subject: '¡Ya eres Mini Creador STRIX!', html: brandedEmail('¡Tu solicitud fue aprobada!', emailBody) });
    } catch (emailError) { console.warn('[Mini Creadores] No se pudo enviar el correo de aprobación:', emailError.message); }
    return res.json({ success: true, message: 'Mini Creador aprobado. Cupo asignado y notificación por correo intentada.' });
  }
  if (action === 'reject') {
    if (creator.status !== 'pending') return res.status(409).json({ success: false, error: 'Solo se pueden rechazar solicitudes pendientes.' });
    await MiniCreator.updateOne({ _id: creator._id, status: 'pending' }, { $set: { status: 'rejected', updatedAt: new Date() }, $unset: { code: 1 } });
    return res.json({ success: true, message: 'Solicitud rechazada. El código quedó libre.' });
  }
  if (action === 'reactivate') {
    if (creator.status !== 'removed') return res.status(409).json({ success: false, error: 'Solo se puede reactivar a un creador retirado.' });
    let capacity;
    try { capacity = await MiniCreatorCapacity.findOneAndUpdate({ _id: 'global', activeCount: { $lt: 8 } }, { $inc: { activeCount: 1 } }, { new: true, upsert: true }); }
    catch (err) { if (err.code === 11000) return res.status(409).json({ success: false, error: 'Ya hay ocho Mini Creadores activos. Retira uno antes de reactivar a otro.' }); throw err; }
    if (!capacity || capacity.activeCount > 8) return res.status(409).json({ success: false, error: 'Ya hay ocho Mini Creadores activos. Retira uno antes de reactivar a otro.' });
    const restored = await MiniCreator.findOneAndUpdate({ _id: creator._id, status: 'removed' }, { $set: { status: 'active', reactivatedAt: new Date(), updatedAt: new Date() }, $unset: { removedAt: 1 } }, { new: true });
    if (!restored) { await MiniCreatorCapacity.updateOne({ _id: 'global' }, { $inc: { activeCount: -1 } }); return res.status(409).json({ success: false, error: 'El creador ya no está retirado.' }); }
    return res.json({ success: true, message: 'Mini Creador reactivado. Su código vuelve a aceptar compras y conserva su historial.' });
  }
  if (action === 'remove') {
    if (creator.status !== 'active') return res.status(409).json({ success: false, error: 'Solo se puede retirar a un creador activo.' });
    const removed = await MiniCreator.findOneAndUpdate({ _id: creator._id, status: 'active' }, { $set: { status: 'removed', removedAt: new Date(), updatedAt: new Date() } }, { new: true });
    if (!removed) return res.status(409).json({ success: false, error: 'El creador ya no está activo.' });
    await MiniCreatorCapacity.updateOne({ _id: 'global', activeCount: { $gt: 0 } }, { $inc: { activeCount: -1 } });
    return res.json({ success: true, message: 'Creador retirado. El cupo fue liberado y el historial se conserva.' });
  }
  return res.status(400).json({ success: false, error: 'Acción no válida.' });
});


 
// TORNEOS STRIX: consulta pública, inscripción verificada y administración.
function publicTournament(tournament, registeredUid = '') {
  if (!tournament) return null;
  const data = tournament.toObject ? tournament.toObject() : { ...tournament };
  const roomVisible = data.status === 'live' && data.showRoom === true;
  const uidForStatus = /^[0-9]{6,15}$/.test(String(registeredUid || '')) ? String(registeredUid) : '';
  const alreadyRegistered = !!uidForStatus && (data.participants || []).some(p => String(p.uid) === uidForStatus);
  return {
    id: String(data._id), title: data.title, description: data.description, game: data.game,
    format: data.format, mode: data.mode, maxPlayers: data.maxPlayers,
    participantCount: data.participantCount || data.participants?.length || 0,
    status: data.status, freeEntry: data.freeEntry, startsAt: data.startsAt,
    rules: data.rules, showRoom: roomVisible, alreadyRegistered,
    roomId: roomVisible ? data.roomId : '', roomPassword: roomVisible ? data.roomPassword : '',
    winnerUid: data.winnerUid, winnerName: data.winnerName, winners: (data.winners || []).slice(0, 3).map(w => ({ place: w.place, name: w.name, uid: w.uid, prize: w.prize })), booyahImage: data.booyahImage,
    participants: (data.participants || []).map(p => ({ id: String(p._id), uidMasked: String(p.uid || '').length > 4 ? String(p.uid).slice(0, 2) + '••••' + String(p.uid).slice(-2) : String(p.uid || ''), playerName: p.playerName, registeredAt: p.registeredAt })),
    createdAt: data.createdAt, updatedAt: data.updatedAt
  };
}
app.get('/api/torneos/activo', async (req, res) => {
  const tournament = await Tournament.findOne({ published: true, status: { $ne: 'draft' } }).sort({ createdAt: -1 }).lean();
  res.set('Cache-Control', 'no-store, max-age=0');
  const registeredUid = String(req.query.uid || '').trim();
  res.json({ success: true, tournament: publicTournament(tournament, registeredUid) });
});
app.post('/api/torneos/verificar-id', tournamentVerifyLimiter, async (req, res) => {
  const uid = String(req.body?.uid || '').trim();
  if (!/^[0-9]{6,15}$/.test(uid)) return res.status(400).json({ success: false, valid: false, error: 'Introduce un UID de 6 a 15 dígitos.' });
  const tournament = await Tournament.findOne({ published: true, status: 'open' }).select('_id').sort({ createdAt: -1 }).lean();
  if (!tournament) return res.status(409).json({ success: false, valid: false, error: 'No hay inscripciones abiertas en este momento.' });
  const result = await processUidVerification(uid, req.clientIp);
  res.json({ success: !!result?.valid, valid: !!result?.valid, playerName: result?.playerName || result?.AccountName || null, cached: !!result?.cached, error: result?.error || null });
});
app.post('/api/torneos/inscripcion', tournamentSignupLimiter, async (req, res) => {
  const uid = String(req.body?.uid || '').trim();
  if (!/^[0-9]{6,15}$/.test(uid)) return res.status(400).json({ success: false, error: 'Introduce un ID de Free Fire válido de entre 6 y 15 dígitos.' });
  const tournament = await Tournament.findOne({ published: true, status: 'open' }).sort({ createdAt: -1 });
  if (!tournament) return res.status(409).json({ success: false, error: 'No hay inscripciones abiertas en este momento.' });
  if ((tournament.participantCount || 0) >= tournament.maxPlayers) return res.status(409).json({ success: false, error: 'Los cupos de este torneo ya están completos.' });
  if (tournament.participants.some(p => p.uid === uid)) return res.status(409).json({ success: false, error: 'Este ID ya está inscrito en el torneo.' });
  const verification = await processUidVerification(uid, req.clientIp);
  if (!verification?.valid) return res.status(400).json({ success: false, error: verification?.error || 'No se pudo verificar este ID de Free Fire. Comprueba el número e inténtalo de nuevo.' });
  const playerName = cleanText(verification.playerName || verification.AccountName || 'Jugador Free Fire', 100);
  const updated = await Tournament.findOneAndUpdate(
    { _id: tournament._id, published: true, status: 'open', participantCount: { $lt: tournament.maxPlayers }, 'participants.uid': { $ne: uid } },
    { $push: { participants: { uid, playerName, registeredAt: new Date() } }, $inc: { participantCount: 1 }, $set: { updatedAt: new Date() } },
    { new: true, runValidators: true }
  );
  if (!updated) {
    const latest = await Tournament.findById(tournament._id).select('status participantCount maxPlayers participants.uid').lean();
    if (latest?.participants?.some(p => p.uid === uid)) return res.status(409).json({ success: false, error: 'Este ID ya está inscrito en el torneo.' });
    return res.status(409).json({ success: false, error: latest?.status !== 'open' ? 'Las inscripciones ya fueron cerradas.' : 'Los cupos de este torneo se acaban de completar.' });
  }
  res.status(201).json({ success: true, message: '¡Inscripción confirmada! Ya estás dentro del torneo.', participant: { uid, playerName }, participantCount: updated.participantCount });
});
function adminTournament(tournament) { const data = publicTournament(tournament); if (!data) return null; data.participants = (tournament.participants || []).map(p => ({ id: String(p._id), uid: p.uid, playerName: p.playerName, registeredAt: p.registeredAt })); data.roomId = tournament.roomId || ''; data.roomPassword = tournament.roomPassword || ''; data.showRoom = tournament.showRoom === true; return data; }
app.get('/api/admin/torneos', ...adminOnly, async (req, res) => {
  const tournaments = await Tournament.find().sort({ createdAt: -1 }).limit(100).lean();
  res.set('Cache-Control', 'no-store, max-age=0');
  res.json({ success: true, tournaments: tournaments.map(adminTournament) });
});
app.post('/api/admin/torneos', ...adminOnly, async (req, res) => {
  const title = cleanText(req.body?.title || 'Torneo STRIX', 120);
  const maxPlayers = Math.max(1, Math.min(500, Math.floor(Number(req.body?.maxPlayers) || 50)));
  const mode = ['Solo','Dúo','Escuadra'].includes(req.body?.mode) ? req.body.mode : 'Solo';
  const status = ['draft','open','closed','live','finished'].includes(req.body?.status) ? req.body.status : 'draft';
  const tournament = await Tournament.create({
    title, description: cleanText(req.body?.description, 3000), game: 'Free Fire', format: 'BR', mode,
    maxPlayers, status, published: req.body?.published === true, freeEntry: req.body?.freeEntry !== false,
    startsAt: req.body?.startsAt ? new Date(req.body.startsAt) : null,
    rules: cleanText(req.body?.rules, 5000), updatedAt: new Date()
  });
  res.status(201).json({ success: true, tournament: adminTournament(tournament) });
});
app.patch('/api/admin/torneos/:id', ...adminOnly, async (req, res) => {
  if (!validObjectId(req.params.id)) return res.status(400).json({ success: false, error: 'Torneo no válido.' });
  const tournament = await Tournament.findById(req.params.id);
  if (!tournament) return res.status(404).json({ success: false, error: 'Torneo no encontrado.' });
  const body = req.body || {};
  if (body.title !== undefined) tournament.title = cleanText(body.title, 120);
  if (body.description !== undefined) tournament.description = cleanText(body.description, 3000);
  if (body.maxPlayers !== undefined) {
    const cap = Math.floor(Number(body.maxPlayers));
    if (!Number.isInteger(cap) || cap < 1 || cap > 500 || cap < tournament.participantCount) return res.status(400).json({ success: false, error: 'El límite debe estar entre los inscritos actuales y 500 jugadores.' });
    tournament.maxPlayers = cap;
  }
  if (body.mode !== undefined && ['Solo','Dúo','Escuadra'].includes(body.mode)) tournament.mode = body.mode;
  if (body.status !== undefined) {
    if (!['draft','open','closed','live','finished'].includes(body.status)) return res.status(400).json({ success: false, error: 'Estado de torneo no válido.' });
    tournament.status = body.status;
  }
  if (body.published !== undefined) tournament.published = body.published === true;
  if (body.freeEntry !== undefined) tournament.freeEntry = body.freeEntry === true;
  if (body.startsAt !== undefined) tournament.startsAt = body.startsAt ? new Date(body.startsAt) : null;
  if (body.rules !== undefined) tournament.rules = cleanText(body.rules, 5000);
  if (body.roomId !== undefined) tournament.roomId = cleanText(body.roomId, 40);
  if (body.roomPassword !== undefined) tournament.roomPassword = cleanText(body.roomPassword, 40);
  if (body.showRoom !== undefined) tournament.showRoom = body.showRoom === true;
  if (body.winnerUid !== undefined) tournament.winnerUid = cleanText(body.winnerUid, 20);
  if (body.winnerName !== undefined) tournament.winnerName = cleanText(body.winnerName, 100);
  if (body.winners !== undefined) {
    if (!Array.isArray(body.winners)) return res.status(400).json({ success: false, error: 'El podio debe ser una lista de ganadores.' });
    tournament.winners = body.winners.slice(0, 3).map((w, i) => ({ place: i + 1, name: cleanText(w?.name, 100), uid: cleanText(w?.uid, 20), prize: cleanText(w?.prize, 120) })).filter(w => w.name);
  }
  tournament.updatedAt = new Date();
  await tournament.save();
  res.json({ success: true, tournament: adminTournament(tournament) });
});
app.delete('/api/admin/torneos/:id', ...adminOnly, async (req, res) => {
  if (!validObjectId(req.params.id)) return res.status(400).json({ success: false, error: 'Torneo no válido.' });
  const deleted = await Tournament.findByIdAndDelete(req.params.id);
  if (!deleted) return res.status(404).json({ success: false, error: 'Torneo no encontrado.' });
  res.json({ success: true, message: 'Torneo eliminado correctamente.' });
});
app.post('/api/admin/torneos/:id/booyah', ...adminOnly, upload.single('booyah'), async (req, res) => {
  if (!validObjectId(req.params.id)) return res.status(400).json({ success: false, error: 'Torneo no válido.' });
  if (!req.file) return res.status(400).json({ success: false, error: 'Selecciona una imagen JPG, PNG o WEBP.' });
  const tournament = await Tournament.findById(req.params.id);
  if (!tournament) return res.status(404).json({ success: false, error: 'Torneo no encontrado.' });
  tournament.booyahImage = 'data:' + req.file.mimetype + ';base64,' + req.file.buffer.toString('base64');
  tournament.updatedAt = new Date();
  await tournament.save();
  res.json({ success: true, message: 'Captura del Booyah guardada.', tournament: adminTournament(tournament) });
});
app.delete('/api/admin/torneos/:id/participantes/:participantId', ...adminOnly, async (req, res) => {
  if (!validObjectId(req.params.id) || !validObjectId(req.params.participantId)) return res.status(400).json({ success: false, error: 'Inscripción no válida.' });
  const updated = await Tournament.findOneAndUpdate(
    { _id: req.params.id, 'participants._id': req.params.participantId },
    { $pull: { participants: { _id: req.params.participantId } }, $inc: { participantCount: -1 }, $set: { updatedAt: new Date() } },
    { new: true }
  );
  if (!updated) return res.status(404).json({ success: false, error: 'Jugador no encontrado.' });
  res.json({ success: true, tournament: adminTournament(updated) });
});
 
// ADMIN: usuarios, estadísticas y pagos
// -----------------------------------------------------------------------------
app.get('/api/admin/usuarios', ...adminOnly, async (req, res) => {
  const users = await UserAuth.find().select('nombre email telefono role active totalCompras points createdAt').sort({ createdAt: -1 }).limit(500).lean();
  res.json({ success: true, users });
});
app.patch('/api/admin/usuarios/:id', ...adminOnly, async (req, res) => {
  if (!validObjectId(req.params.id)) return res.status(400).json({ success: false, error: 'ID no válido.' });
  const updates = {};
  if (typeof req.body?.active === 'boolean') updates.active = req.body.active;
  if (req.body?.role === 'user' || req.body?.role === 'admin') updates.role = req.body.role;
  const user = await UserAuth.findByIdAndUpdate(req.params.id, { $set: updates }, { new: true }).select('nombre email role active points totalCompras');
  if (!user) return res.status(404).json({ success: false, error: 'Usuario no encontrado.' });
  res.json({ success: true, user });
});
app.get('/api/admin/pagos', ...adminOnly, async (req, res) => {
  const payments = await PaymentReference.find({ deletedFromAdminAt: null }).sort({ verifiedAt: -1 }).limit(500).lean();
  res.json({ success: true, payments });
});
app.delete('/api/admin/pagos/:id', ...adminOnly, async (req, res) => {
  if (!validObjectId(req.params.id)) return res.status(400).json({ success: false, error: 'ID de pago no válido.' });
  const payment = await PaymentReference.findOneAndUpdate(
    { _id: req.params.id, deletedFromAdminAt: null },
    { $set: { deletedFromAdminAt: new Date(), deletedFromAdminBy: req.user?.email || 'admin' } },
    { new: true }
  );
  if (!payment) return res.status(404).json({ success: false, error: 'El pago no existe o ya fue eliminado de la lista.' });
  res.json({ success: true, message: 'Pago eliminado de la lista. El pedido y el bloqueo de la referencia se conservaron.' });
});
app.get('/api/admin/stats', ...adminOnly, async (req, res) => {
  const [users, orders, completed, pending, revenue, chats, reviews] = await Promise.all([
    UserAuth.countDocuments(), Order.countDocuments(), Order.countDocuments({ status: 'Completado' }), Order.countDocuments({ status: 'Pendiente' }),
    Order.aggregate([{ $match: { status: 'Completado' } }, { $group: { _id: null, total: { $sum: '$amountBs' } } }]),
    SupportChat.countDocuments(), Review.countDocuments()
  ]);
  res.json({ success: true, stats: { users, orders, completed, pending, revenueBs: revenue[0]?.total || 0, chats, reviews } });
});

// -----------------------------------------------------------------------------
// SEMILLAS INICIALES + ADMIN BOOTSTRAP
// -----------------------------------------------------------------------------
const DEFAULT_GAMES = [
  ['freefire', 'Free Fire'], ['roblox', 'Roblox'], ['bloodstrike', 'Blood Strike'], ['mobilelegends', 'Mobile Legends'],
  ['leagueoflegends', 'League of Legends'], ['clashroyale', 'Clash Royale'], ['clashofclans', 'Clash of Clans'],
  ['brawlstars', 'Brawl Stars'], ['minecraft', 'Minecraft (PC)'], ['valorant', 'Valorant Points'], ['genshinimpact', 'Genshin Impact'],
  ['pubgmobile', 'PUBG Mobile'], ['arenabreakout', 'Arena Breakout'], ['marvelrivals', 'Marvel Rivals'], ['playstation', 'PlayStation'],
  ['xbox', 'Xbox'], ['nintendo', 'Nintendo'], ['steam', 'Steam'], ['eneba', 'Eneba'], ['fortnite', 'Fortnite (PC)'],
  ['discordnitro', 'Discord Nitro'], ['spotify', 'Spotify'], ['canva', 'Canva'], ['duolingo', 'Duolingo'], ['netflix', 'Netflix'],
  ['hbomax', 'HBO Max'], ['disney', 'Disney+'], ['crunchyroll', 'Crunchyroll']
];
const DEFAULT_CATALOG=[
  ['free-fire','Free Fire','games','images/games/free-fire.webp','4.9','39K vendidos',true],
  ['roblox','Roblox','games','images/games/roblox.png','4.8','7K vendidos',false],
  ['bloodstrike','BloodStrike','games','images/games/bloodstrike.png','4.8','4K vendidos',false],
  ['mobile-legends','Mobile Legends','games','images/games/mobile-legends.webp','','0 vendidos',false],
  ['arena-breakout','Arena Breakout','games','images/games/arena-breakout.webp','','0 vendidos',false],
  ['valorant-points','Valorant Points','games','images/games/valorant-points.webp','4.9','860 vendidos',false],
  ['genshin-impact','Genshin Impact','games','images/games/genshin-impact.webp','','0 vendidos',false],
  ['pubg-mobile','PUBG Mobile','games','images/games/pubg-mobile.webp','','0 vendidos',false],
  ['clash-of-clans','Clash of Clans','games','images/games/clash-of-clans.png','4.9','1.8K vendidos',false],
  ['clash-royale','Clash Royale','games','images/games/clash-royale.png','4.8','1.2K vendidos',false],
  ['minecraft-pc','Minecraft (PC)','games','images/games/minecraft-pc.webp','4.8','2.6K vendidos',false],
  ['brawl-stars','Brawl Stars','games','images/games/brawl-stars.webp','','0 vendidos',false],
  ['playstation','PlayStation','giftcards','images/giftcards/playstation.png','','0 vendidos',false],
  ['xbox','Xbox','giftcards','images/giftcards/xbox.png','','0 vendidos',false],
  ['nintendo','Nintendo','giftcards','images/giftcards/nintendo.png','','0 vendidos',false],
  ['steam','Steam','giftcards','images/giftcards/steam.png','','0 vendidos',false],
  ['eneba','Eneba','giftcards','images/giftcards/eneba.png','','0 vendidos',false],
  ['discord-nitro','Discord Nitro','giftcards','images/packages/discord/Discord-nitro.webp','','0 vendidos',false],
  ['discord-basic','Discord Basic','giftcards','images/packages/discord/Discord-nitro-basic.webp','','0 vendidos',false],
  ['spotify','Spotify','subscriptions','images/subscriptions/spotify.png','','0 vendidos',false],
  ['canva','Canva','subscriptions','images/subscriptions/canva.webp','','0 vendidos',false],
  ['duolingo','Duolingo','subscriptions','images/subscriptions/duolingo.webp','','0 vendidos',false],
  ['netflix','Netflix','subscriptions','images/subscriptions/netflix.png','','0 vendidos',false],
  ['hbo-max','HBO Max','subscriptions','images/subscriptions/hbomax.png','','0 vendidos',false],
  ['disney-plus','Disney+','subscriptions','images/subscriptions/disney+.png','','0 vendidos',false]
].map(([productId,name,category,image,rating,sales,popular])=>({productId,name,category,image,rating,sales,popular,active:true,maintenance:false}));

async function initializeDatabase() {
  try { await PushSubscription.collection.dropIndex('endpoint_1'); } catch (_) {}
  await PushSubscription.updateMany({ audience: { $exists: false } }, { $set: { audience: 'admin', orderIds: [] } });
  await MiniCreatorCapacity.updateOne({ _id: 'global' }, { $setOnInsert: { activeCount: await MiniCreator.countDocuments({ status: 'active' }) } }, { upsert: true });
  await GameStatus.bulkWrite(DEFAULT_GAMES.map(([gameId, name]) => ({ updateOne: { filter: { gameId }, update: { $setOnInsert: { gameId, name, maintenance: false } }, upsert: true } })));
  await Product.bulkWrite(DEFAULT_CATALOG.map(product=>({
    updateOne:{filter:{productId:product.productId},update:{$setOnInsert:product},upsert:true}
  })));
  // Inicializa Clash of Clans solo si no tiene paquetes: conserva los precios editados en el panel.
  await Product.updateOne(
    { productId: 'clash-of-clans', $or: [{ packages: { $exists: false } }, { packages: { $size: 0 } }] },
    { $set: { packages: DEFAULT_COC_PACKAGES, updatedAt: new Date() } }
  );
  // Migra los paquetes históricos de Roblox a MongoDB una sola vez si el producto aún no tiene paquetes.
  await Product.updateOne(
    { productId: 'roblox', $or: [{ packages: { $exists: false } }, { packages: { $size: 0 } }] },
    { $set: { packages: DEFAULT_ROBLOX_PACKAGES, updatedAt: new Date() } }
  );
  // Discord Nitro y Basic: agrega precios iniciales solo si aún no hay paquetes configurados.
  for (const [productId, packages] of Object.entries(DEFAULT_DISCORD_PACKAGES)) {
    await Product.updateOne(
      { productId, $or: [{ packages: { $exists: false } }, { packages: { $size: 0 } }] },
      { $set: { packages, updatedAt: new Date() } }
    );
  }
  await Product.updateOne({ productId: 'discord-nitro', image: 'images/giftcards/discord-nitro.webp' }, { $set: { image: 'images/packages/discord/Discord-nitro.webp', updatedAt: new Date() } });
  await Product.updateOne(
    { productId: 'playstation', $or: [{ packages: { $exists: false } }, { packages: { $size: 0 } }] },
    { $set: { packages: DEFAULT_PLAYSTATION_PACKAGES, updatedAt: new Date() } }
  );




  if (ADMIN_EMAIL && ADMIN_PASSWORD) {
    let admin = await UserAuth.findOne({ email: ADMIN_EMAIL }).select('+passwordHash +password');
    if (!admin) {
      admin = await UserAuth.create({ nombre: 'STRIX Admin', email: ADMIN_EMAIL, passwordHash: await bcrypt.hash(ADMIN_PASSWORD, 12), role: 'admin' });
      console.log('[Admin] Usuario administrador inicial creado.');
    } else if (admin.role !== 'admin') {
      admin.role = 'admin';
      await admin.save();
      console.log('[Admin] Rol de administrador asignado a ADMIN_EMAIL.');
    }
  } else {
    console.warn('[Admin] ADMIN_EMAIL / ADMIN_PASSWORD no configurados: crea/promueve el administrador antes de usar el panel.');
  }
  console.log('✅ STRIX Store: colecciones inicializadas.');
}

// -----------------------------------------------------------------------------
// ERRORES
// -----------------------------------------------------------------------------
app.use((req, res) => res.status(404).json({ success: false, error: 'Ruta no encontrada.' }));
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err instanceof multer.MulterError) return res.status(400).json({ success: false, error: 'Archivo demasiado grande o inválido.' });
  if (err.message?.includes('CORS')) return res.status(403).json({ success: false, error: 'Origen no autorizado.' });
  console.error('[API Error]', err.stack || err.message);
  res.status(500).json({ success: false, error: 'Error interno del servidor.' });
});

// Render: iniciar el servidor solo cuando MongoDB haya conectado correctamente.
mongoose.connect(MONGODB_URI, { serverSelectionTimeoutMS: 15000 })
  .then(async () => {
    console.log('✅ Conectado a MongoDB Atlas.');
    await initializeDatabase();
    app.listen(PORT, () => console.log(`🚀 STRIX Store API activo en el puerto ${PORT}.`));
  })
  .catch(err => {
    console.error('❌ No se pudo conectar a MongoDB:', err.message);
    process.exit(1);
  });

// Limpieza diaria de chats de invitados inactivos por 90 días.
setInterval(async () => {
  try {
    const expiration = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
    await SupportChat.deleteMany({ lastActivity: { $lt: expiration } });
  } catch (err) { console.error('[Chat cleanup]', err.message); }
}, 24 * 60 * 60 * 1000).unref();

module.exports = app;

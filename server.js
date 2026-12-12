require("dotenv").config();

const express = require("express");
const cors = require("cors");
const crypto = require("crypto");
const { initializeApp, cert } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");
const { RtcTokenBuilder, RtcRole } = require("agora-token");

initializeApp({
  credential: cert(require("./serviceAccountKey.json"))
});

const app = express();
const db = getFirestore();

app.use(cors());
app.use(express.json({ limit: "1mb" }));
app.use(express.static(__dirname));

const APP_ID = process.env.AGORA_APP_ID;
const APP_CERTIFICATE = process.env.AGORA_APP_CERTIFICATE;
const COIN_TO_PKR = 1.5;
const PLATFORM_FEE_RATE = 0.10;

const GIFTS = {
  rose: { name: "Pink Rose", coins: 10, emoji: "🌹" },cd "C:\Users\Ali Akbar\OneDrive\Desktop\AL"
  heart: { name: "Love Heart", coins: 25, emoji: "💖" },
  coffee: { name: "Hot Coffee", coins: 50, emoji: "☕" },
  ring: { name: "Diamond Ring", coins: 100, emoji: "💍" },
  car: { name: "Sports Car", coins: 500, emoji: "🏎️" },
  yacht: { name: "Luxury Yacht", coins: 1000, emoji: "🛥️" },
  crown: { name: "Royal Crown", coins: 1500, emoji: "👑" },
  lion: { name: "Running Lion", coins: 2500, emoji: "🦁" }
};

async function requireUser(req, res, next) {
  try {
    const authHeader = req.headers.authorization || "";
    const idToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
    if (!idToken) return res.status(401).json({ error: "Login required." });
    req.user = await getAuth().verifyIdToken(idToken);
    next();
  } catch (error) {
    console.error("Authentication error:", error.message);
    return res.status(401).json({ error: "Authentication failed. Please sign in again." });
  }
}

function validId(value) {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
}

function feeFor(coins) {
  return Math.round(coins * PLATFORM_FEE_RATE);
}

function cleanText(value, maxLength) {
  return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

app.get("/health", (_req, res) => res.json({ ok: true, service: "ARENA LIVE" }));

// Agora RTC token endpoint.
app.post("/rtc-token", requireUser, async (req, res) => {
  try {
    const channel = req.body.channel;
    if (
      !APP_ID ||
      !APP_CERTIFICATE ||
      !channel ||
      !/^[a-zA-Z0-9_-]{1,64}$/.test(channel)
    ) {
      return res.status(400).json({ error: "Invalid request." });
    }

    const hash = crypto.createHash("sha256").update(req.user.uid).digest();
    const uid = (hash.readUInt32BE(0) % 4294967295) + 1;
    const privilegeExpire = Math.floor(Date.now() / 1000) + 3600;
    const token = RtcTokenBuilder.buildTokenWithUid(
      APP_ID, APP_CERTIFICATE, channel, uid, RtcRole.PUBLISHER, privilegeExpire
    );

    return res.json({ token, appId: APP_ID, uid, channel });
  } catch (error) {
    console.error("Token error:", error.message);
    return res.status(500).json({ error: "Could not create Agora token." });
  }
});

// Gift: sender pays 100%, receiver receives 90%, platform records 10%.
app.post("/gift", requireUser, async (req, res) => {
  try {
    const senderUid = req.user.uid;
    const roomId = req.body.roomId;
    const receiverUid = req.body.receiverUid;
    const gift = GIFTS[req.body.giftId];

    if (!validId(roomId) || !validId(receiverUid) || !gift) {
      return res.status(400).json({ error: "Invalid gift request." });
    }
    if (senderUid === receiverUid) {
      return res.status(400).json({ error: "Aap apne aap ko gift nahi bhej sakte." });
    }

    const roomRef = db.collection("liveRooms").doc(roomId);
    const senderRef = db.collection("users").doc(senderUid);
    const receiverRef = db.collection("users").doc(receiverUid);
    const senderParticipantRef = roomRef.collection("participants").doc(senderUid);
    const receiverParticipantRef = roomRef.collection("participants").doc(receiverUid);
    const giftRef = roomRef.collection("gifts").doc();
    const treasuryRef = db.collection("platform").doc("treasury");

    const feeCoins = feeFor(gift.coins);
    const receiverCoins = gift.coins - feeCoins;

    const result = await db.runTransaction(async (tx) => {
      const [roomSnap, senderSnap, receiverSnap, senderPartSnap, receiverPartSnap] =
        await Promise.all([
          tx.get(roomRef), tx.get(senderRef), tx.get(receiverRef),
          tx.get(senderParticipantRef), tx.get(receiverParticipantRef)
        ]);

      if (!roomSnap.exists || roomSnap.data().active !== true) {
        throw new Error("Live room ab active nahi hai.");
      }
      const room = roomSnap.data();
      if (!senderPartSnap.exists) throw new Error("Gift bhejne ke liye room mein join hona zaroori hai.");
      if (receiverUid !== room.hostUid && !receiverPartSnap.exists) {
        throw new Error("Gift receiver ab is room mein nahi hai.");
      }
      if (!senderSnap.exists || !receiverSnap.exists) {
        throw new Error("Sender ya receiver ka wallet profile nahi mila.");
      }

      const senderBalance = Math.max(0, Number(senderSnap.data().coins) || 0);
      const receiverBalance = Math.max(0, Number(receiverSnap.data().coins) || 0);
      if (senderBalance < gift.coins) throw new Error("Not enough coins. Please top up.");

      const senderData = senderSnap.data();
      const receiverData = receiverSnap.data();
      const event = {
        senderUid,
        senderName: cleanText(senderData.name, 40) || "User",
        senderDp: cleanText(senderData.dp, 1000),
        receiverUid,
        receiverName: cleanText(receiverData.name, 40) || "User",
        receiverDp: cleanText(receiverData.dp, 1000),
        giftId: req.body.giftId,
        giftName: gift.name,
        emoji: gift.emoji,
        coins: gift.coins,
        feeCoins,
        receiverCoins,
        createdAt: FieldValue.serverTimestamp()
      };

      tx.update(senderRef, {
        coins: senderBalance - gift.coins,
        updatedAt: FieldValue.serverTimestamp()
      });
      tx.update(receiverRef, {
        coins: receiverBalance + receiverCoins,
        updatedAt: FieldValue.serverTimestamp()
      });
      tx.create(giftRef, event);
      tx.set(treasuryRef, {
        giftFeeCoins: FieldValue.increment(feeCoins),
        updatedAt: FieldValue.serverTimestamp()
      }, { merge: true });

      if (receiverUid === room.hostUid) {
        tx.update(roomRef, { totalEarnedCoins: FieldValue.increment(receiverCoins) });
      }

      return { senderBalance: senderBalance - gift.coins, receiverCoins, feeCoins };
    });

    return res.json({ ok: true, ...result });
  } catch (error) {
    console.error("Gift transaction error:", error);
    const clientError = [
      "Live room ab active nahi hai.",
      "Gift bhejne ke liye room mein join hona zaroori hai.",
      "Gift receiver ab is room mein nahi hai.",
      "Sender ya receiver ka wallet profile nahi mila.",
      "Not enough coins. Please top up.",
      "Aap apne aap ko gift nahi bhej sakte."
    ].includes(error.message);
    return res.status(clientError ? 400 : 500).json({
      error: clientError ? error.message : "Gift transaction failed. Please try again."
    });
  }
});

// Withdrawal request: debit requested coins once; payout is 90% after the platform fee.
app.post("/withdraw", requireUser, async (req, res) => {
  try {
    const uid = req.user.uid;
    const coins = Number(req.body.coins);
    const method = cleanText(req.body.method, 30);
    const holder = cleanText(req.body.holder, 80);
    const account = cleanText(req.body.account, 40);

    if (!Number.isSafeInteger(coins) || coins < 10 || coins > 100000000) {
      return res.status(400).json({ error: "Enter valid coins amount." });
    }
    if (!["EasyPaisa", "JazzCash", "Bank Transfer"].includes(method) || !holder || !account) {
      return res.status(400).json({ error: "Withdrawal details incomplete hain." });
    }

    const userRef = db.collection("users").doc(uid);
    const withdrawalRef = db.collection("withdrawRequests").doc();
    const treasuryRef = db.collection("platform").doc("treasury");
    const feeCoins = feeFor(coins);
    const payoutCoins = coins - feeCoins;
    const payoutPkr = Number((payoutCoins * COIN_TO_PKR).toFixed(2));

    const withdrawal = await db.runTransaction(async (tx) => {
      const userSnap = await tx.get(userRef);
      if (!userSnap.exists) throw new Error("Wallet profile nahi mila.");
      const balance = Math.max(0, Number(userSnap.data().coins) || 0);
      if (balance < coins) throw new Error("Insufficient coins balance!");

      const userName = cleanText(userSnap.data().name, 40) || req.user.name || "User";
      const createdAt = new Date().toISOString();
      const data = {
        userUid: uid,
        userId: uid,
        userName,
        grossCoins: coins,
        feeCoins,
        payoutCoins,
        payoutPkr,
        method,
        holder,
        account,
        status: "pending",
        createdAt: FieldValue.serverTimestamp()
      };

      tx.update(userRef, {
        coins: balance - coins,
        updatedAt: FieldValue.serverTimestamp()
      });
      tx.create(withdrawalRef, data);
      tx.set(treasuryRef, {
        withdrawalFeeCoins: FieldValue.increment(feeCoins),
        updatedAt: FieldValue.serverTimestamp()
      }, { merge: true });

      return {
        id: withdrawalRef.id, userId: uid, userName, coins, pkr: payoutPkr, grossCoins: coins,
        feeCoins, payoutCoins, payoutPkr, method, holder, account,
        date: createdAt, status: "pending", balance: balance - coins
      };
    });

    return res.json({ ok: true, balance: withdrawal.balance, withdrawal });
  } catch (error) {
    console.error("Withdrawal transaction error:", error);
    const known = ["Wallet profile nahi mila.", "Insufficient coins balance!"];
    return res.status(known.includes(error.message) ? 400 : 500).json({
      error: known.includes(error.message) ? error.message : "Withdrawal request save nahi hui."
    });
  }
});

// End live: only the room host can close it; gift credits are already in the wallet.
app.post("/end-live", requireUser, async (req, res) => {
  try {
    const uid = req.user.uid;
    const roomId = req.body.roomId;
    if (!validId(roomId)) return res.status(400).json({ error: "Invalid room." });

    const roomRef = db.collection("liveRooms").doc(roomId);
    const userRef = db.collection("users").doc(uid);

    const result = await db.runTransaction(async (tx) => {
      const [roomSnap, userSnap] = await Promise.all([tx.get(roomRef), tx.get(userRef)]);
      if (!roomSnap.exists) throw new Error("Live room nahi mila.");
      const room = roomSnap.data();
      if (room.hostUid !== uid) throw new Error("Sirf host live end kar sakta hai.");

      if (room.active === true) {
        tx.update(roomRef, {
          active: false,
          endedAt: FieldValue.serverTimestamp(),
          viewerCount: 0
        });
      }
      const totalEarnedCoins = Math.max(0, Number(room.totalEarnedCoins) || 0);
      const balance = userSnap.exists ? Math.max(0, Number(userSnap.data().coins) || 0) : 0;
      return { totalEarnedCoins, balance };
    });

    return res.json({ ok: true, ...result });
  } catch (error) {
    console.error("End live error:", error);
    const known = ["Live room nahi mila.", "Sirf host live end kar sakta hai."];
    return res.status(known.includes(error.message) ? 403 : 500).json({
      error: known.includes(error.message) ? error.message : "Live end nahi ho saka."
    });
  }
});

app.listen(3000, "0.0.0.0", () => {
  console.log("ARENA LIVE Secure API running on port 3000");
});

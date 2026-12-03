import { firebaseConfig } from "./firebase-config.js";
import { initializeApp } from "https://www.gstatic.com/firebasejs/11.6.1/firebase-app.js";
import {
  browserLocalPersistence,
  createUserWithEmailAndPassword,
  getAuth,
  getIdToken,
  onAuthStateChanged,
  reload,
  sendEmailVerification,
  setPersistence,
  signInWithEmailAndPassword,
  signOut,
  updateProfile,
} from "https://www.gstatic.com/firebasejs/11.6.1/firebase-auth.js";
import {
  collection,
  doc,
  getDoc,
  getFirestore,
  limit,
  onSnapshot,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
} from "https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js";

const $ = (selector) => document.querySelector(selector);
const screens = {
  auth: $("#auth-screen"),
  verification: $("#verification-screen"),
  lobby: $("#lobby-screen"),
  game: $("#game-screen"),
};
const DAY = 24 * 60 * 60 * 1000;
const MAIN_ROOM_ID = "main";
const STARTING_RANGE = 4;
const MAX_RANGE = STARTING_RANGE + 3;
const PLAYER_COLORS = [
  "#c7f36b", "#70a5ff", "#ff8c70", "#d4a0ff", "#55d6be",
  "#ffd166", "#ff70a6", "#88d498", "#f79d65", "#8bd3dd",
  "#c3a6ff", "#f2a7b5", "#a4d65e", "#6ec6ff", "#ffb36b",
];
let app;
let auth;
let db;
let currentUser = null;
let currentRoomId = null;
let currentRoom = null;
let roomUnsubscribe = null;
let chatUnsubscribe = null;
let lobbyRoomUnsubscribe = null;
let actionMode = "move";
let selectedUid = null;
let authMode = "login";
let toastTimer;
let pendingInviteInProgress = false;
let domainAccessError = null;
let configReady = Object.values(firebaseConfig).every(
  (value) => typeof value === "string" && value.length > 0 && !value.startsWith("YOUR_"),
);

function showScreen(name) {
  for (const [screenName, element] of Object.entries(screens)) {
    element.classList.toggle("hidden", screenName !== name);
  }
}

function setConnection(connected, label = connected ? "CONNECTED" : "OFFLINE") {
  $("#connection-dot").classList.toggle("offline", !connected);
  $("#connection-label").textContent = label;
}

function toast(message, isError = false) {
  const element = $("#toast");
  element.textContent = message;
  element.classList.toggle("error", isError);
  element.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => element.classList.add("hidden"), 3600);
}

function friendlyError(error) {
  const messages = {
    "auth/email-already-in-use": "That email already has an account. Sign in instead.",
    "auth/invalid-credential": "Email or password is incorrect.",
    "auth/invalid-email": "Enter a valid email address.",
    "auth/weak-password": "Choose a password with at least 6 characters.",
    "auth/too-many-requests": "Too many attempts. Wait a little and try again.",
    "permission-denied": "Firestore rejected this request. In project tankgame-a2d64, publish firestore.rules under Firestore → Rules. Also confirm you're signed in with a verified @pleasantonusd.net email; after verifying, refresh the page.",
    "unavailable": "Could not reach Firebase. Check your connection and try again.",
  };
  return messages[error?.code] || error?.message || "Something went wrong. Please try again.";
}

function showAuthError(message) {
  const element = $("#auth-error");
  element.textContent = message;
  element.classList.remove("hidden");
}

function setAuthMode(mode) {
  authMode = mode;
  const signingUp = mode === "signup";
  $("#login-tab").classList.toggle("active", !signingUp);
  $("#signup-tab").classList.toggle("active", signingUp);
  $("#login-tab").setAttribute("aria-selected", String(!signingUp));
  $("#signup-tab").setAttribute("aria-selected", String(signingUp));
  $("#auth-heading").textContent = signingUp ? "Join the board." : "Welcome back.";
  $("#auth-description").textContent = signingUp
    ? "Use your @pleasantonusd.net email. Verify it to join the shared board."
    : "Sign in to rejoin your alliance.";
  $("#display-name-input").classList.toggle("hidden", !signingUp);
  $("#display-name-label").classList.toggle("hidden", !signingUp);
  $("#display-name-input").required = signingUp;
  $("#invite-field").classList.toggle("hidden", !signingUp);
  $("#password-input").autocomplete = signingUp ? "new-password" : "current-password";
  $("#auth-submit").innerHTML = signingUp
    ? 'Create account <span aria-hidden="true">↗</span>'
    : 'Sign in <span aria-hidden="true">↗</span>';
  $("#auth-error").classList.add("hidden");
}

function toUtcDay(timestamp = Date.now()) {
  return new Date(timestamp).toISOString().slice(0, 10);
}

function nextUtcMidnight(timestamp = Date.now()) {
  const date = new Date(timestamp);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1);
}

function activePlayers(room) {
  return Object.values(room.players || {}).filter((player) => player.alive);
}

function distance(a, b) {
  return Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));
}

function withinAttackRange(a, b, range) {
  return Math.hypot(a.x - b.x, a.y - b.y) <= range;
}

function occupied(room, x, y, ignoredUid = null) {
  return Object.entries(room.players || {}).some(
    ([uid, player]) => uid !== ignoredUid && player.alive && player.x === x && player.y === y,
  ) || (room.tombstones || []).some((stone) => stone.x === x && stone.y === y);
}

function randomFreePosition(room) {
  const spaces = [];
  for (let y = 0; y < room.size; y += 1) {
    for (let x = 0; x < room.size; x += 1) {
      if (!occupied(room, x, y)) spaces.push({ x, y });
    }
  }
  if (!spaces.length) throw new Error("This board is full. Ask the host to start a larger game.");
  return spaces[Math.floor(Math.random() * spaces.length)];
}

function makePlayer(user, name, room) {
  const position = randomFreePosition(room);
  const colorIndex = (Object.keys(room.players || {}).length + 0) % PLAYER_COLORS.length;
  return {
    uid: user.uid,
    name: name.trim().slice(0, 24),
    color: PLAYER_COLORS[colorIndex],
    x: position.x,
    y: position.y,
    hearts: 3,
    ap: 1,
    range: STARTING_RANGE,
    alive: true,
    peaceVoted: false,
  };
}

function chatReference(roomId) {
  return doc(collection(db, "rooms", roomId, "chat"));
}

function chatData(text) {
  return {
    authorUid: currentUser.uid,
    authorName: displayNameFor(currentUser).slice(0, 24),
    text,
    createdAt: serverTimestamp(),
  };
}

function rememberRoom(roomId) {
  if (!currentUser) return;
  const key = `alliance:rooms:${currentUser.uid}`;
  const rooms = JSON.parse(localStorage.getItem(key) || "[]").filter((id) => id !== roomId);
  localStorage.setItem(key, JSON.stringify([roomId, ...rooms].slice(0, 8)));
  localStorage.setItem(`alliance:lastRoom:${currentUser.uid}`, roomId);
}

function displayNameFor(user) {
  return user.displayName?.trim() || user.email?.split("@")[0] || "Player";
}

function isAllowedDistrictEmail(email) {
  return typeof email === "string" && email.trim().toLowerCase().endsWith("@pleasantonusd.net");
}

function createRoomState(roomId, roomName, size, player) {
  const now = Date.now();
  return {
    id: roomId,
    name: roomName.trim().slice(0, 32),
    size,
    hostUid: currentUser.uid,
    hostName: player.name,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
    nextDropAt: nextUtcMidnight(now),
    status: "active",
    winnerUid: null,
    completionReason: null,
    worldPeaceEnabled: false,
    worldPeaceVotes: [],
    players: { [currentUser.uid]: player },
    playerUids: [currentUser.uid],
    maxPlayers: 20,
    tombstones: [],
    juryVotes: { date: toUtcDay(now), votesByUid: {} },
  };
}

async function createRoom(event) {
  event.preventDefault();
  if (!currentUser) return;
  const button = event.currentTarget.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    const roomRef = doc(db, "rooms", MAIN_ROOM_ID);
    const size = 20;
    const roomName = $("#room-name-input").value.trim();
    if (!roomName) throw new Error("Give your game a name.");
    const draftRoom = { size, players: {}, tombstones: [] };
    const player = makePlayer(currentUser, displayNameFor(currentUser), draftRoom);
    await runTransaction(db, async (transaction) => {
      const existing = await transaction.get(roomRef);
      if (existing.exists()) throw new Error("The shared game already exists. Join it from the lobby.");
      transaction.set(roomRef, createRoomState(roomRef.id, roomName, size, player));
    });
    rememberRoom(roomRef.id);
    await openRoom(roomRef.id);
  } catch (error) {
    toast(friendlyError(error), true);
  } finally {
    button.disabled = false;
  }
}

async function addPlayerToRoom(roomId, inviteCode = null) {
  if (!currentUser) throw new Error("Sign in before joining a game.");
  if (roomId !== MAIN_ROOM_ID) throw new Error("Alliance has one shared game. Join it from the lobby.");
  const roomRef = doc(db, "rooms", roomId);
  const inviteRef = inviteCode ? doc(db, "invites", inviteCode.toUpperCase()) : null;
  await runTransaction(db, async (transaction) => {
    const inviteSnapshot = inviteRef ? await transaction.get(inviteRef) : null;
    const roomSnapshot = await transaction.get(roomRef);
    if (!roomSnapshot.exists()) throw new Error("That room could not be found.");
    if (inviteRef && (!inviteSnapshot?.exists() || inviteSnapshot.data().usedBy)) {
      throw new Error("That invite code is invalid or has already been used.");
    }
    if (inviteRef && inviteSnapshot.data().roomId !== roomId) {
      throw new Error("That invite does not belong to this room.");
    }
    const room = roomSnapshot.data();
    if (room.players[currentUser.uid]) {
      if (inviteRef) transaction.update(inviteRef, { usedBy: currentUser.uid });
      return;
    }
    if (room.status !== "active") throw new Error("This game has already ended.");
    if (room.playerUids.length >= room.maxPlayers) {
      throw new Error("The shared game is full (20 players maximum).");
    }
    const name = displayNameFor(currentUser);
    const player = makePlayer(currentUser, name, room);
    transaction.update(roomRef, {
      [`players.${currentUser.uid}`]: player,
      playerUids: [...room.playerUids, currentUser.uid],
      updatedAt: serverTimestamp(),
    });
    if (inviteRef) transaction.update(inviteRef, { usedBy: currentUser.uid });
  });
  rememberRoom(roomId);
  await openRoom(roomId);
}

async function joinRoom(event) {
  event.preventDefault();
  const inviteCode = $("#invite-input").value.trim().toUpperCase();
  try {
    if (inviteCode) {
      const inviteSnapshot = await getDoc(doc(db, "invites", inviteCode));
      if (!inviteSnapshot.exists() || inviteSnapshot.data().usedBy) {
        throw new Error("That invite code is invalid or has already been used.");
      }
      await addPlayerToRoom(inviteSnapshot.data().roomId, inviteCode);
    } else {
      await addPlayerToRoom(MAIN_ROOM_ID);
    }
  } catch (error) {
    toast(friendlyError(error), true);
  }
}

async function createAccountInvite(code) {
  const inviteRef = doc(db, "invites", code);
  await runTransaction(db, async (transaction) => {
    const existing = await transaction.get(inviteRef);
    if (existing.exists()) throw new Error("Invite code collision. Generate another code.");
    transaction.set(inviteRef, {
      roomId: currentRoomId,
      createdBy: currentUser.uid,
      usedBy: null,
      createdAt: serverTimestamp(),
    });
  });
}

function makeInviteCode() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const randomValues = new Uint8Array(6);
  crypto.getRandomValues(randomValues);
  return Array.from(randomValues, (value) => alphabet[value % alphabet.length]).join("");
}

async function createInvite() {
  const button = $("#create-invite-button");
  button.disabled = true;
  try {
    let code;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      code = makeInviteCode();
      try {
        await createAccountInvite(code);
        break;
      } catch (error) {
        if (error.message !== "Invite code collision. Generate another code." || attempt === 2) throw error;
      }
    }
    $("#invite-result").textContent = code;
    $("#invite-result").classList.remove("hidden");
    toast("Invite code created. Share it with one new player.");
  } catch (error) {
    toast(friendlyError(error), true);
  } finally {
    button.disabled = false;
  }
}

async function handleAuthState(user) {
  currentUser = user;
  $("#user-label").textContent = user ? displayNameFor(user) : "";
  $("#sign-out-button").classList.toggle("hidden", !user);
  if (!user) {
    stopRoomListeners();
    currentRoomId = null;
    currentRoom = null;
    showScreen("auth");
    renderAuthAvailability();
    if (domainAccessError) {
      showAuthError(domainAccessError);
      domainAccessError = null;
    }
    return;
  }

  if (!isAllowedDistrictEmail(user.email)) {
    domainAccessError = "Use an email address ending in @pleasantonusd.net to play.";
    await signOut(auth);
    return;
  }
  if (!user.emailVerified) {
    stopRoomListeners();
    currentRoomId = null;
    currentRoom = null;
    $("#verification-address").textContent = user.email;
    $("#verification-status").textContent = "Your account is waiting for email verification.";
    showScreen("verification");
    setConnection(true, "VERIFY EMAIL");
    return;
  }

  setConnection(navigator.onLine);
  showScreen("lobby");
  watchLobbyRoom();
  const pendingInviteKey = `alliance:pendingInvite:${user.uid}`;
  const pendingInviteCode = localStorage.getItem(pendingInviteKey);
  if (pendingInviteCode && !pendingInviteInProgress) {
    pendingInviteInProgress = true;
    try {
      const invite = await getDoc(doc(db, "invites", pendingInviteCode));
      if (!invite.exists() || invite.data().usedBy) {
        localStorage.removeItem(pendingInviteKey);
        throw new Error("Your saved invite is no longer available. Join the shared game from the lobby.");
      }
      await addPlayerToRoom(invite.data().roomId, pendingInviteCode);
      localStorage.removeItem(pendingInviteKey);
      return;
    } catch (error) {
      toast(friendlyError(error), true);
    } finally {
      pendingInviteInProgress = false;
    }
  }
  const lastRoom = localStorage.getItem(`alliance:lastRoom:${user.uid}`);
  if (lastRoom) {
    getDoc(doc(db, "rooms", lastRoom)).then((snapshot) => {
      if (currentUser?.uid === user.uid && snapshot.exists() && snapshot.data().players?.[user.uid]) openRoom(lastRoom);
      else if (currentUser?.uid === user.uid) localStorage.removeItem(`alliance:lastRoom:${user.uid}`);
    }).catch((error) => toast(friendlyError(error), true));
  }
}

function renderAuthAvailability() {
  $("#setup-notice").classList.toggle("hidden", configReady);
  const disabled = !configReady;
  $("#auth-submit").disabled = disabled;
  for (const field of $("#auth-form").querySelectorAll("input")) field.disabled = disabled;
  if (disabled) {
    showAuthError("Firebase is not configured yet. Follow the README setup steps, then reload this page.");
  } else {
    $("#auth-error").classList.add("hidden");
  }
}

async function submitAuth(event) {
  event.preventDefault();
  if (!auth || !configReady) return;
  const formData = new FormData(event.currentTarget);
  const email = String(formData.get("email") || "").trim();
  const password = String(formData.get("password") || "");
  const name = String(formData.get("displayName") || "").trim();
  const inviteCode = String(formData.get("inviteCode") || "").trim().toUpperCase();
  const submitButton = $("#auth-submit");
  submitButton.disabled = true;
  $("#auth-error").classList.add("hidden");
  try {
    await setPersistence(auth, browserLocalPersistence);
    if (!isAllowedDistrictEmail(email)) {
      throw new Error("Use an email address ending in @pleasantonusd.net.");
    }
    if (authMode === "signup") {
      if (!name) throw new Error("Choose a display name for the board.");
      const credential = await createUserWithEmailAndPassword(auth, email, password);
      await updateProfile(credential.user, { displayName: name.slice(0, 24) });
      currentUser = credential.user;
      if (inviteCode) {
        localStorage.setItem(`alliance:pendingInvite:${credential.user.uid}`, inviteCode);
      }
      await sendEmailVerification(credential.user, { url: window.location.href });
      $("#verification-address").textContent = email;
      $("#verification-status").textContent = "Your verification email is on its way. Check your inbox, then return here.";
      showScreen("verification");
    } else {
      const credential = await signInWithEmailAndPassword(auth, email, password);
      if (!credential.user.emailVerified) {
        await sendEmailVerification(credential.user, { url: window.location.href });
        $("#verification-status").textContent = `A verification email was sent to ${credential.user.email}.`;
      }
    }
  } catch (error) {
    if (auth.currentUser) {
      if (!auth.currentUser.emailVerified) {
        $("#verification-address").textContent = auth.currentUser.email || email;
        $("#verification-status").textContent = "Your account is not verified yet. Use the email link, then check again.";
        showScreen("verification");
      } else {
        showScreen("lobby");
      }
      toast(friendlyError(error), true);
    } else {
      showAuthError(friendlyError(error));
    }
  } finally {
    submitButton.disabled = !configReady;
  }
}

async function resendVerificationEmail() {
  if (!auth.currentUser || auth.currentUser.emailVerified) return;
  const button = $("#resend-verification-button");
  button.disabled = true;
  try {
    await sendEmailVerification(auth.currentUser, { url: window.location.href });
    $("#verification-status").textContent = `A new verification email was sent to ${auth.currentUser.email}.`;
  } catch (error) {
    $("#verification-status").textContent = friendlyError(error);
  } finally {
    button.disabled = false;
  }
}

async function checkEmailVerification() {
  const button = $("#check-verification-button");
  if (!auth.currentUser) return;
  button.disabled = true;
  try {
    await reload(auth.currentUser);
    if (auth.currentUser.emailVerified) {
      await getIdToken(auth.currentUser, true);
      await handleAuthState(auth.currentUser);
    } else {
      $("#verification-status").textContent = "Not verified yet. Open the link in your email, then try again.";
    }
  } catch (error) {
    $("#verification-status").textContent = friendlyError(error);
  } finally {
    button.disabled = false;
  }
}

function stopRoomListeners() {
  roomUnsubscribe?.();
  chatUnsubscribe?.();
  lobbyRoomUnsubscribe?.();
  roomUnsubscribe = null;
  chatUnsubscribe = null;
  lobbyRoomUnsubscribe = null;
}

async function openRoom(roomId) {
  if (!currentUser) return;
  stopRoomListeners();
  currentRoomId = roomId;
  currentRoom = null;
  selectedUid = currentUser.uid;
  actionMode = "move";
  rememberRoom(roomId);
  showScreen("game");
  $("#invite-result").classList.add("hidden");
  roomUnsubscribe = onSnapshot(doc(db, "rooms", roomId), (snapshot) => {
    if (!snapshot.exists()) {
      toast("This room no longer exists.", true);
      backToLobby();
      return;
    }
    currentRoom = snapshot.data();
    renderGame();
    processDueDailyDrop().catch((error) => toast(friendlyError(error), true));
  }, (error) => toast(friendlyError(error), true));
  const chatQuery = query(collection(db, "rooms", roomId, "chat"), orderBy("createdAt", "desc"), limit(60));
  chatUnsubscribe = onSnapshot(chatQuery, (snapshot) => renderChat(snapshot.docs.map((entry) => entry.data())), (error) => toast(friendlyError(error), true));
}

function backToLobby() {
  stopRoomListeners();
  if (currentUser) localStorage.removeItem(`alliance:lastRoom:${currentUser.uid}`);
  currentRoomId = null;
  currentRoom = null;
  showScreen("lobby");
  watchLobbyRoom();
}

function stateForUpdates(updates) {
  return { updates };
}

async function mutateRoom(makeChange) {
  if (!currentRoomId || !currentUser) return;
  const roomRef = doc(db, "rooms", currentRoomId);
  await runTransaction(db, async (transaction) => {
    const snapshot = await transaction.get(roomRef);
    if (!snapshot.exists()) throw new Error("This room no longer exists.");
    const room = snapshot.data();
    const change = makeChange(room);
    if (!change) return;
    transaction.update(roomRef, { ...change.updates, updatedAt: serverTimestamp() });
  });
}

function requireLivingPlayer(room, uid = currentUser.uid) {
  const player = room.players?.[uid];
  if (!player || !player.alive) throw new Error("Only living players can take that action.");
  if (room.status !== "active") throw new Error("This game has ended.");
  return player;
}

function withGameEnd(room, players, extraUpdates = {}) {
  const survivors = activePlayers({ ...room, players });
  if (survivors.length <= 1) {
    return {
      ...extraUpdates,
      status: "completed",
      winnerUid: survivors[0]?.uid || null,
      completionReason: "last-player-standing",
    };
  }
  return extraUpdates;
}

function setMode(mode) {
  actionMode = mode;
  document.querySelectorAll(".action-button").forEach((button) => {
    button.classList.toggle("active", button.dataset.mode === mode);
  });
  renderGame();
}

async function movePlayer(x, y) {
  try {
    await mutateRoom((room) => {
      const player = requireLivingPlayer(room);
      if (player.ap < 1) throw new Error("You need 1 AP to move.");
      if (distance(player, { x, y }) !== 1) throw new Error("Choose an adjacent tile, including diagonals.");
      if (occupied(room, x, y, currentUser.uid)) throw new Error("That tile is occupied or blocked.");
      const nextPlayers = {
        ...room.players,
        [currentUser.uid]: { ...player, x, y, ap: player.ap - 1 },
      };
      return stateForUpdates({
        players: nextPlayers,
      });
    });
  } catch (error) {
    toast(friendlyError(error), true);
  }
}

async function attackPlayer(targetUid) {
  try {
    await mutateRoom((room) => {
      const attacker = requireLivingPlayer(room);
      const target = room.players[targetUid];
      if (!target?.alive || targetUid === currentUser.uid) throw new Error("Choose another living player.");
      if (attacker.ap < 1) throw new Error("You need 1 AP to shoot.");
      if (!withinAttackRange(attacker, target, attacker.range)) throw new Error("That player is outside your range.");
      const hearts = target.hearts - 1;
      const nextPlayers = {
        ...room.players,
        [currentUser.uid]: { ...attacker, ap: attacker.ap - 1 },
        [targetUid]: { ...target, hearts, alive: hearts > 0 },
      };
      const tombstones = hearts > 0
        ? room.tombstones
        : [...room.tombstones, { x: target.x, y: target.y, name: target.name }];
      const endState = withGameEnd(room, nextPlayers, { tombstones });
      return stateForUpdates({
        players: nextPlayers,
        ...endState,
      });
    });
  } catch (error) {
    toast(friendlyError(error), true);
  }
}

async function upgradeRange() {
  try {
    await mutateRoom((room) => {
      const player = requireLivingPlayer(room);
      if (player.ap < 3) throw new Error("Range upgrades cost 3 AP.");
      if (player.range >= MAX_RANGE) throw new Error(`Range is already at its maximum of ${MAX_RANGE}.`);
      const nextPlayer = { ...player, ap: player.ap - 3, range: player.range + 1 };
      return stateForUpdates({
        players: { ...room.players, [currentUser.uid]: nextPlayer },
      });
    });
  } catch (error) {
    toast(friendlyError(error), true);
  }
}

async function giftPlayer(targetUid) {
  const giftType = $("#gift-type").value;
  const amount = Number($("#gift-amount").value);
  try {
    await mutateRoom((room) => {
      const giver = requireLivingPlayer(room);
      const target = room.players[targetUid];
      if (!target?.alive || targetUid === currentUser.uid) throw new Error("Choose another living player.");
      if (!withinAttackRange(giver, target, giver.range)) throw new Error("That player is outside your range.");
      if (!Number.isInteger(amount) || amount < 1) throw new Error("Gift at least 1 point or heart.");
      const nextPlayers = { ...room.players };
      let tombstones = room.tombstones;
      if (giftType === "ap") {
        if (giver.ap < amount) throw new Error(`You only have ${giver.ap} AP to gift.`);
        nextPlayers[currentUser.uid] = { ...giver, ap: giver.ap - amount };
        nextPlayers[targetUid] = { ...target, ap: target.ap + amount };
      } else {
        if (giver.hearts < amount) throw new Error(`You only have ${giver.hearts} heart${giver.hearts === 1 ? "" : "s"} to gift.`);
        const giverHearts = giver.hearts - amount;
        const targetHearts = target.hearts + amount;
        nextPlayers[currentUser.uid] = { ...giver, hearts: giverHearts, alive: giverHearts > 0 };
        nextPlayers[targetUid] = { ...target, hearts: targetHearts };
        if (giverHearts === 0) {
          tombstones = [...room.tombstones, { x: giver.x, y: giver.y, name: giver.name }];
        }
      }
      const endState = withGameEnd(room, nextPlayers, { tombstones });
      return stateForUpdates({ players: nextPlayers, ...endState });
    });
  } catch (error) {
    toast(friendlyError(error), true);
  }
}

async function castJuryVote() {
  const targetUid = $("#jury-target").value;
  try {
    await mutateRoom((room) => {
      const voter = room.players[currentUser.uid];
      if (!voter || voter.alive) throw new Error("Only eliminated players can vote in the Jury.");
      if (room.status !== "active") throw new Error("This game has ended.");
      const target = room.players[targetUid];
      if (!target?.alive) throw new Error("Choose a living player.");
      const today = toUtcDay();
      const juryVotes = room.juryVotes?.date === today
        ? { ...room.juryVotes, votesByUid: { ...room.juryVotes.votesByUid } }
        : { date: today, votesByUid: {} };
      if (juryVotes.votesByUid[currentUser.uid]) throw new Error("You have already voted today.");
      juryVotes.votesByUid[currentUser.uid] = targetUid;
      const votesForTarget = Object.values(juryVotes.votesByUid).filter((uid) => uid === targetUid).length;
      let players = room.players;
      if (votesForTarget % 3 === 0) {
        players = {
          ...room.players,
          [targetUid]: { ...target, ap: target.ap + 1 },
        };
      }
      return stateForUpdates({ juryVotes, players });
    });
  } catch (error) {
    toast(friendlyError(error), true);
  }
}

async function castPeaceVote() {
  try {
    await mutateRoom((room) => {
      requireLivingPlayer(room);
      if (!room.worldPeaceEnabled) throw new Error("The host has not enabled a World Peace vote.");
      const votes = new Set(room.worldPeaceVotes || []);
      if (votes.has(currentUser.uid)) throw new Error("You already voted for World Peace.");
      votes.add(currentUser.uid);
      const worldPeaceVotes = [...votes];
      const done = activePlayers(room).every((candidate) => votes.has(candidate.uid));
      const updates = done
        ? { worldPeaceVotes, status: "completed", winnerUid: null, completionReason: "world-peace" }
        : { worldPeaceVotes };
      return stateForUpdates(updates);
    });
  } catch (error) {
    toast(friendlyError(error), true);
  }
}

async function toggleWorldPeace() {
  try {
    await mutateRoom((room) => {
      if (room.hostUid !== currentUser.uid) throw new Error("Only the host can change this setting.");
      if (room.status !== "active") throw new Error("This game has ended.");
      const enabled = !room.worldPeaceEnabled;
      return stateForUpdates({
        worldPeaceEnabled: enabled,
        worldPeaceVotes: [],
      });
    });
  } catch (error) {
    toast(friendlyError(error), true);
  }
}

async function applyDailyDrop(manual = false) {
  if (!currentRoomId || !currentUser) return;
  const roomRef = doc(db, "rooms", currentRoomId);
  await runTransaction(db, async (transaction) => {
    const snapshot = await transaction.get(roomRef);
    if (!snapshot.exists()) throw new Error("This room no longer exists.");
    const room = snapshot.data();
    if (room.status !== "active") return;
    if (manual) {
      if (room.hostUid !== currentUser.uid) throw new Error("Only the host can trigger the daily AP drop.");
    } else if (room.nextDropAt > Date.now()) {
      return;
    }
    const elapsedDrops = manual
      ? 1
      : Math.floor((Date.now() - room.nextDropAt) / DAY) + 1;
    const players = { ...room.players };
    for (const player of activePlayers(room)) {
      players[player.uid] = { ...player, ap: player.ap + elapsedDrops };
    }
    const updates = { players, updatedAt: serverTimestamp() };
    if (!manual) updates.nextDropAt = room.nextDropAt + elapsedDrops * DAY;
    transaction.update(roomRef, updates);
  });
}

async function processDueDailyDrop() {
  if (!currentRoom || currentRoom.status !== "active" || currentRoom.nextDropAt > Date.now()) return;
  await applyDailyDrop(false);
}

async function manualDailyDrop() {
  const button = $("#daily-drop-button");
  button.disabled = true;
  try {
    await applyDailyDrop(true);
    toast("Daily +1 AP drop triggered.");
  } catch (error) {
    toast(friendlyError(error), true);
  } finally {
    button.disabled = false;
  }
}

function formatCountdown(timestamp) {
  const seconds = Math.max(0, Math.floor((timestamp - Date.now()) / 1000));
  const hours = String(Math.floor(seconds / 3600)).padStart(2, "0");
  const minutes = String(Math.floor((seconds % 3600) / 60)).padStart(2, "0");
  const remainder = String(seconds % 60).padStart(2, "0");
  return `${hours}:${minutes}:${remainder}`;
}

function renderBoard() {
  if (!currentRoom) return;
  const board = $("#board");
  const room = currentRoom;
  const self = room.players[currentUser.uid];
  board.replaceChildren();
  board.style.gridTemplateColumns = `repeat(${room.size}, minmax(0, 1fr))`;
  board.style.gridTemplateRows = `repeat(${room.size}, minmax(0, 1fr))`;
  board.setAttribute("aria-rowcount", String(room.size));
  board.setAttribute("aria-colcount", String(room.size));
  const occupants = new Map();
  for (const [uid, player] of Object.entries(room.players)) {
    if (player.alive) occupants.set(`${player.x},${player.y}`, { uid, player });
  }
  const tombstones = new Map((room.tombstones || []).map((stone) => [`${stone.x},${stone.y}`, stone]));
  for (let y = 0; y < room.size; y += 1) {
    for (let x = 0; x < room.size; x += 1) {
      const key = `${x},${y}`;
      const occupant = occupants.get(key);
      const stone = tombstones.get(key);
      const cell = document.createElement("button");
      cell.type = "button";
      cell.className = "board-cell";
      cell.setAttribute("role", "gridcell");
      cell.setAttribute("aria-label", occupant
        ? `${occupant.player.name}, ${occupant.player.hearts} hearts, ${occupant.player.ap} AP, range ${occupant.player.range}`
        : stone ? `Tombstone: ${stone.name}` : `Empty tile, column ${x + 1}, row ${y + 1}`);
      if (self?.alive && withinAttackRange(self, { x, y }, self.range)) cell.classList.add("in-range");
      if (self?.alive && distance(self, { x, y }) === 1 && !occupant && !stone) cell.classList.add("move-range");
      if (occupant?.uid === selectedUid) cell.classList.add("selected-cell");
      if (occupant) {
        const tile = document.createElement("span");
        tile.className = "tile-player";
        tile.style.backgroundColor = occupant.player.color;
        const name = document.createElement("span");
        name.className = "tile-name";
        name.textContent = occupant.player.name;
        const stats = document.createElement("span");
        stats.className = "tile-stats";
        stats.textContent = `♥${occupant.player.hearts} · ${occupant.player.ap}AP · R${occupant.player.range}`;
        tile.append(name, stats);
        cell.append(tile);
      } else if (stone) {
        cell.classList.add("tombstone");
        cell.innerHTML = '<span class="tile-tombstone" aria-hidden="true">×</span>';
      }
      cell.addEventListener("click", () => handleBoardClick(x, y, occupants.get(key)));
      board.append(cell);
    }
  }
  $("#board-dimensions").textContent = `${room.size} × ${room.size}`;
}

function handleBoardClick(x, y, occupant) {
  if (!currentRoom) return;
  if (actionMode === "move" && !occupant && currentRoom.players[currentUser.uid]?.alive) {
    movePlayer(x, y);
    return;
  }
  if (!occupant) return;
  selectedUid = occupant.uid;
  if (actionMode === "attack") {
    attackPlayer(occupant.uid);
  } else if (actionMode === "gift") {
    if (occupant.uid === currentUser.uid) toast("Choose another player to receive the gift.", true);
    else {
      $("#action-hint").textContent = `Selected ${occupant.player.name}. Choose a gift and amount below.`;
      renderBoard();
    }
  } else {
    renderGame();
  }
}

function renderRoster() {
  const players = Object.values(currentRoom.players || {}).sort((a, b) => Number(b.alive) - Number(a.alive) || a.name.localeCompare(b.name));
  $("#player-count").textContent = String(activePlayers(currentRoom).length);
  const roster = $("#player-roster");
  roster.replaceChildren();
  for (const player of players) {
    const row = document.createElement("div");
    row.className = `roster-player${player.uid === currentUser.uid ? " is-self" : ""}${player.alive ? "" : " dead"}`;
    const swatch = document.createElement("span");
    swatch.className = "roster-swatch";
    swatch.style.backgroundColor = player.alive ? player.color : "#667085";
    const copy = document.createElement("span");
    copy.className = "roster-copy";
    const name = document.createElement("span");
    name.className = "roster-name";
    name.textContent = `${player.name}${player.uid === currentRoom.hostUid ? " · HOST" : ""}`;
    const stats = document.createElement("span");
    stats.className = "roster-stats";
    stats.textContent = player.alive ? `♥ ${player.hearts}  ·  ${player.ap} AP  ·  RANGE ${player.range}` : "ELIMINATED · JURY";
    copy.append(name, stats);
    row.append(swatch, copy);
    roster.append(row);
  }
}

function renderJury() {
  const deadPlayers = Object.values(currentRoom.players || {}).filter((player) => !player.alive);
  $("#jury-count").textContent = String(deadPlayers.length);
  const list = $("#jury-list");
  list.replaceChildren();
  if (deadPlayers.length) {
    for (const player of deadPlayers) {
      const chip = document.createElement("span");
      chip.className = "jury-chip";
      chip.textContent = player.name;
      list.append(chip);
    }
  } else {
    const empty = document.createElement("span");
    empty.className = "empty-note";
    empty.textContent = "No one has fallen. Yet.";
    list.append(empty);
  }
}

function renderJuryControls() {
  const self = currentRoom.players[currentUser.uid];
  const availableTargets = activePlayers(currentRoom);
  const isJuror = self && !self.alive && currentRoom.status === "active";
  $("#jury-controls").classList.toggle("hidden", !isJuror);
  if (!isJuror) return;
  const select = $("#jury-target");
  const currentValue = select.value;
  select.replaceChildren();
  for (const player of availableTargets) {
    const option = document.createElement("option");
    option.value = player.uid;
    option.textContent = player.name;
    select.append(option);
  }
  if (availableTargets.some((player) => player.uid === currentValue)) select.value = currentValue;
  const voted = currentRoom.juryVotes?.date === toUtcDay()
    && Boolean(currentRoom.juryVotes?.votesByUid?.[currentUser.uid]);
  $("#jury-vote-button").disabled = voted || !availableTargets.length;
  $("#jury-vote-status").textContent = voted ? "Your jury vote is in for today. New votes open at 00:00 UTC." : "One vote per UTC day.";
}

function renderPeace() {
  const self = currentRoom.players[currentUser.uid];
  const enabled = currentRoom.worldPeaceEnabled && currentRoom.status === "active";
  $("#peace-panel").classList.toggle(
    "hidden",
    !currentRoom.worldPeaceEnabled && currentRoom.completionReason !== "world-peace",
  );
  $("#peace-vote-button").disabled = !enabled || !self?.alive || currentRoom.worldPeaceVotes?.includes(currentUser.uid);
  $("#peace-vote-button").textContent = currentRoom.worldPeaceVotes?.includes(currentUser.uid) ? "Vote recorded" : "Vote for peace";
  $("#peace-vote-status").textContent = currentRoom.worldPeaceEnabled
    ? `${currentRoom.worldPeaceVotes?.length || 0} / ${activePlayers(currentRoom).length} living players agree.`
    : currentRoom.completionReason === "world-peace" ? "The players chose a shared victory." : "The host has not opened a vote.";
}

function renderActionPanel() {
  const self = currentRoom.players[currentUser.uid];
  const aliveAndPlaying = Boolean(self?.alive && currentRoom.status === "active");
  $("#self-ap").textContent = `${self?.ap ?? 0} AP`;
  $("#action-heading").textContent = aliveAndPlaying ? "Choose an action" : self && !self.alive ? "Your moves are over" : "Spectating";
  const modeHints = {
    move: "Choose an adjacent empty tile, including diagonals.",
    attack: "Choose a living player inside the circular range.",
    gift: "Choose a player inside your circular range, then select a gift.",
    upgrade: `Spend 3 AP for +1 range. Maximum: ${MAX_RANGE}.`,
  };
  $("#action-hint").textContent = modeHints[actionMode];
  $("#action-buttons").classList.toggle("hidden", !aliveAndPlaying);
  $("#gift-controls").classList.toggle("hidden", !aliveAndPlaying || actionMode !== "gift");
  document.querySelectorAll(".action-button").forEach((button) => {
    const mode = button.dataset.mode;
    button.disabled = !aliveAndPlaying
      || (mode === "move" && self.ap < 1)
      || (mode === "attack" && self.ap < 1)
      || (mode === "upgrade" && (self.ap < 3 || self.range >= MAX_RANGE));
    button.classList.toggle("active", mode === actionMode);
  });
  const upgradeDetails = document.querySelector('[data-mode="upgrade"] small');
  upgradeDetails.textContent = self?.range >= MAX_RANGE
    ? `MAX RANGE · R${MAX_RANGE}`
    : `3 AP · +1 · max R${MAX_RANGE}`;
  if (actionMode === "upgrade" && self?.range >= MAX_RANGE) {
    $("#action-hint").textContent = `Your attack range is maxed out at ${MAX_RANGE}.`;
  }
  renderJuryControls();
  renderPeace();
}

function renderChat(messages) {
  const feed = $("#chat-feed");
  feed.replaceChildren();
  if (!messages.length) {
    const empty = document.createElement("p");
    empty.className = "muted";
    empty.textContent = "No messages yet. Make the first move.";
    feed.append(empty);
    return;
  }
  for (const entry of [...messages].reverse()) {
    const item = document.createElement("article");
    item.className = `chat-message${entry.authorUid === currentUser.uid ? " own-message" : ""}`;
    const meta = document.createElement("div");
    meta.className = "chat-meta";
    const timestamp = entry.createdAt?.toDate?.();
    meta.textContent = `${entry.authorName || "PLAYER"}${timestamp ? ` · ${timestamp.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : ""}`;
    const body = document.createElement("div");
    body.className = "chat-text";
    body.textContent = entry.text;
    item.append(meta, body);
    feed.append(item);
  }
  feed.scrollTop = feed.scrollHeight;
}

async function sendChatMessage(event) {
  event.preventDefault();
  if (!currentRoomId || !currentUser) return;
  const input = $("#chat-input");
  const text = input.value.trim();
  if (!text) return;
  if (text.length > 300) {
    toast("Chat messages can be up to 300 characters.", true);
    return;
  }
  const button = $("#chat-send-button");
  button.disabled = true;
  try {
    await setDoc(chatReference(currentRoomId), chatData(text));
    input.value = "";
  } catch (error) {
    toast(error?.code === "permission-denied"
      ? "Chat is writable for joined players. Publish the latest firestore.rules from this repository in Firebase, then reload the game."
      : friendlyError(error), true);
  } finally {
    button.disabled = false;
    input.focus();
  }
}

function renderGame() {
  if (!currentRoom || !currentUser) return;
  $("#game-title").textContent = currentRoom.name;
  $("#room-tag").textContent = "ONE SHARED BOARD";
  $("#game-status").textContent = currentRoom.status === "active"
    ? "LIVE GAME"
    : currentRoom.completionReason === "world-peace" ? "SHARED VICTORY" : "GAME OVER";
  $("#game-status").classList.toggle("completed", currentRoom.status !== "active");
  $("#drop-countdown").textContent = currentRoom.status === "active"
    ? `NEXT DROP — ${formatCountdown(currentRoom.nextDropAt)} UTC`
    : "GAME COMPLETE";
  $("#host-panel").classList.toggle("hidden", currentRoom.hostUid !== currentUser.uid);
  $("#world-peace-toggle").textContent = currentRoom.worldPeaceEnabled ? "Close world peace vote" : "Enable world peace vote";
  $("#world-peace-toggle").disabled = currentRoom.status !== "active";
  $("#daily-drop-button").disabled = currentRoom.status !== "active";
  $("#create-invite-button").disabled = currentRoom.status !== "active";
  renderBoard();
  renderRoster();
  renderJury();
  renderActionPanel();
}

function watchLobbyRoom() {
  lobbyRoomUnsubscribe?.();
  lobbyRoomUnsubscribe = onSnapshot(doc(db, "rooms", MAIN_ROOM_ID), (snapshot) => {
    renderLobbyRoom(snapshot.exists() ? snapshot.data() : null);
  }, (error) => toast(friendlyError(error), true));
}

function renderLobbyRoom(room) {
  if (!currentUser) return;
  const container = $("#recent-rooms");
  container.replaceChildren();
  const createPanel = $("#create-room-form").closest(".lobby-panel");
  createPanel.classList.toggle("hidden", Boolean(room));
  const joinButton = $("#join-room-form").querySelector('button[type="submit"]');
  if (!room) {
    joinButton.textContent = "Join the shared game";
    joinButton.disabled = true;
    const empty = document.createElement("p");
    empty.className = "muted";
    empty.textContent = "The 20 × 20 shared board hasn't been started yet.";
    container.append(empty);
    return;
  }
  const alreadyJoined = Boolean(room.players?.[currentUser.uid]);
  joinButton.textContent = alreadyJoined ? "Reopen the shared game" : "Join the shared game";
  joinButton.disabled = (room.status !== "active" || room.playerUids.length >= room.maxPlayers) && !alreadyJoined;
  const button = document.createElement("button");
  button.type = "button";
  button.className = "recent-room";
  const info = document.createElement("span");
  const title = document.createElement("strong");
  title.textContent = room.name;
  const description = document.createElement("span");
  description.textContent = `${room.playerUids.length} / ${room.maxPlayers} joined · ${activePlayers(room).length} active · 20 × 20 · ${room.status === "active" ? "In progress" : "Complete"}`;
  info.append(title, description);
  const open = document.createElement("span");
  open.className = "room-open";
  open.textContent = alreadyJoined ? "OPEN →" : room.playerUids.length >= room.maxPlayers ? "FULL" : "JOIN →";
  button.disabled = (!alreadyJoined && (room.status !== "active" || room.playerUids.length >= room.maxPlayers));
  button.append(info, open);
  button.addEventListener("click", async () => {
    try {
      await addPlayerToRoom(MAIN_ROOM_ID);
    } catch (error) {
      toast(friendlyError(error), true);
    }
  });
  container.append(button);
}

function bindEvents() {
  $("#login-tab").addEventListener("click", () => setAuthMode("login"));
  $("#signup-tab").addEventListener("click", () => setAuthMode("signup"));
  $("#auth-form").addEventListener("submit", submitAuth);
  $("#chat-form").addEventListener("submit", sendChatMessage);
  $("#create-room-form").addEventListener("submit", createRoom);
  $("#join-room-form").addEventListener("submit", joinRoom);
  $("#sign-out-button").addEventListener("click", () => signOut(auth).catch((error) => toast(friendlyError(error), true)));
  $("#verification-signout-button").addEventListener("click", () => signOut(auth).catch((error) => toast(friendlyError(error), true)));
  $("#check-verification-button").addEventListener("click", checkEmailVerification);
  $("#resend-verification-button").addEventListener("click", resendVerificationEmail);
  $("#back-to-lobby").addEventListener("click", backToLobby);
  $("#create-invite-button").addEventListener("click", createInvite);
  $("#daily-drop-button").addEventListener("click", manualDailyDrop);
  $("#world-peace-toggle").addEventListener("click", toggleWorldPeace);
  $("#peace-vote-button").addEventListener("click", castPeaceVote);
  $("#jury-vote-button").addEventListener("click", castJuryVote);
  $("#send-gift-button").addEventListener("click", () => {
    if (!selectedUid || selectedUid === currentUser.uid) {
      toast("Select another player on the board first.", true);
      return;
    }
    giftPlayer(selectedUid);
  });
  document.querySelectorAll(".action-button").forEach((button) => {
    button.addEventListener("click", () => {
      if (button.dataset.mode === "upgrade") upgradeRange();
      else setMode(button.dataset.mode);
    });
  });
  window.addEventListener("online", () => setConnection(true));
  window.addEventListener("offline", () => setConnection(false, "OFFLINE"));
  setInterval(() => {
    if (currentRoom) {
      $("#drop-countdown").textContent = currentRoom.status === "active"
        ? `NEXT DROP — ${formatCountdown(currentRoom.nextDropAt)} UTC`
        : "GAME COMPLETE";
      if (currentRoom.nextDropAt <= Date.now()) processDueDailyDrop().catch((error) => toast(friendlyError(error), true));
    }
  }, 1000);
}

bindEvents();
setAuthMode("login");

if (!configReady) {
  setConnection(false, "SETUP NEEDED");
  renderAuthAvailability();
} else {
  try {
    app = initializeApp(firebaseConfig);
    auth = getAuth(app);
    db = getFirestore(app);
    setPersistence(auth, browserLocalPersistence).catch((error) => {
      console.error("Could not enable persistent sign-in.", error);
      toast(friendlyError(error), true);
    });
    onAuthStateChanged(auth, handleAuthState, (error) => {
      setConnection(false, "AUTH ERROR");
      showAuthError(friendlyError(error));
    });
    setConnection(navigator.onLine);
  } catch (error) {
    configReady = false;
    setConnection(false, "SETUP NEEDED");
    renderAuthAvailability();
    showAuthError(`Firebase could not start: ${friendlyError(error)}`);
  }
}

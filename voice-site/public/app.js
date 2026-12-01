const linkButton = document.querySelector("#linkButton");
const linkCode = document.querySelector("#linkCode");
const linkStatus = document.querySelector("#linkStatus");
const micButton = document.querySelector("#micButton");
const micButtonText = document.querySelector("#micButtonText");
const micIcon = document.querySelector("#micIcon");
const micTitle = document.querySelector("#micTitle");
const micDetail = document.querySelector("#micDetail");
const nearbyList = document.querySelector("#nearbyList");
const nearbyCount = document.querySelector("#nearbyCount");

let me = null;
let micEnabled = false;
let micStream = null;
let socket = null;
let ownPosition = null;
const peers = new Map();
const remoteStreams = new Map();
const micStates = new Map();

const rtcConfig = {
  iceServers: [
    { urls: "stun:stun.l.google.com:19302" },
    { urls: "stun:stun1.l.google.com:19302" },
  ],
};

async function loadMe() {
  const response = await fetch("/api/me");
  me = await response.json();
  return me;
}

const codeFromUrl = new URLSearchParams(window.location.search).get("code");
if (codeFromUrl) {
  linkCode.value = codeFromUrl.toUpperCase();
  linkStatus.textContent = "رمز الربط جاهز.";
  fetch("/api/link-code/redeem", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code: codeFromUrl.toUpperCase() }),
  }).then(async response => {
    const result = await response.json();
    if (response.ok) {
      linkStatus.textContent = "تم الربط ضبط";
      micButton.disabled = false;
      connectVoice();
    } else {
      linkStatus.textContent = result.error || "تعذر الربط.";
    }
  });
}

linkButton.addEventListener("click", async () => {
  const code = linkCode.value.trim();
  if (!code) {
    linkStatus.textContent = "أدخل رمز الربط.";
    return;
  }
  const response = await fetch("/api/link-code/redeem", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code }),
  });
  const result = await response.json();
  if (!response.ok) {
    linkStatus.textContent = result.error || "تعذر الربط.";
    return;
  }
  linkStatus.textContent = "تم الربط ضبط";
  micButton.disabled = false;
  connectVoice();
});

async function connectVoice() {
  if (socket) return;
  await loadMe();
  if (!me.placeId) return;
  socket = io();
  socket.on("connect", () => {
    socket.emit("voice_join", {
      userId: me.robloxUserId,
      placeId: me.placeId,
      micEnabled,
    });
  });

  socket.on("voice_peers", (peerIds) => {
    const nearbyIds = new Set(peerIds.map(String));
    for (const [peerId, peer] of peers) {
      if (!nearbyIds.has(peerId)) {
        peer.close();
        peers.delete(peerId);
        remoteStreams.delete(peerId);
        micStates.delete(peerId);
        document.querySelector(`audio[data-peer="${peerId}"]`)?.remove();
      }
    }
    for (const peerId of nearbyIds) {
      if (peerId !== me.robloxUserId) createPeer(peerId);
    }
  });

  socket.on("voice_signal", async ({ fromUserId, data }) => {
    const peerId = String(fromUserId);
    const peer = peers.get(peerId) || await createPeer(peerId);
    try {
      if (data.type === "candidate") {
        if (peer._ignoreOffer) return;
        if (peer.remoteDescription) await peer.addIceCandidate(data.candidate);
        else peer._pendingCandidates.push(data.candidate);
        return;
      }

      const offerCollision = data.type === "offer" &&
        (peer._makingOffer || peer.signalingState !== "stable");
      peer._ignoreOffer = !peer._polite && offerCollision;
      if (peer._ignoreOffer) return;
      if (offerCollision) await peer.setLocalDescription({ type: "rollback" });
      await peer.setRemoteDescription(data);
      for (const candidate of peer._pendingCandidates.splice(0)) {
        await peer.addIceCandidate(candidate);
      }
      if (data.type === "offer") {
        await peer.setLocalDescription(await peer.createAnswer());
        peer._negotiated = true;
        socket.emit("voice_signal", { targetUserId: peerId, data: peer.localDescription });
      } else {
        peer._negotiated = true;
      }
    } catch (error) {
      console.warn("Voice negotiation failed", error);
    }
  });

  socket.on("mic_state", ({ userId, micEnabled: state }) => {
    micStates.set(userId, state);
  });
}

function compareUserIds(first, second) {
  if (first.length !== second.length) return first.length - second.length;
  return first.localeCompare(second);
}

async function createPeer(peerId) {
  if (peers.has(peerId)) return peers.get(peerId);
  const peer = new RTCPeerConnection(rtcConfig);
  const userOrder = compareUserIds(me.robloxUserId, peerId);
  peer._initiator = userOrder < 0;
  peer._polite = userOrder > 0;
  peer._makingOffer = false;
  peer._ignoreOffer = false;
  peer._negotiated = false;
  peer._pendingCandidates = [];
  peers.set(peerId, peer);
  peer.addTransceiver("audio", { direction: "recvonly" });
  if (micStream) {
    micStream.getTracks().forEach(track => peer.addTrack(track, micStream));
  }
  peer.onnegotiationneeded = async () => {
    if (!peer._negotiated && !peer._initiator) return;
    try {
      peer._makingOffer = true;
      await peer.setLocalDescription();
      if (peer.localDescription?.type === "offer" && peer.signalingState === "have-local-offer") {
        socket.emit("voice_signal", { targetUserId: peerId, data: peer.localDescription });
      }
    } catch (error) {
      console.warn("Unable to create voice offer", error);
    } finally {
      peer._makingOffer = false;
    }
  };
  peer.onicecandidate = ({ candidate }) => {
    if (candidate) socket.emit("voice_signal", { targetUserId: peerId, data: { type: "candidate", candidate } });
  };
  peer.ontrack = ({ streams }) => {
    const [stream] = streams;
    remoteStreams.set(peerId, stream);
    let audio = document.querySelector(`audio[data-peer="${peerId}"]`);
    if (!audio) {
      audio = document.createElement("audio");
      audio.dataset.peer = peerId;
      audio.autoplay = true;
      audio.controls = false;
      document.body.appendChild(audio);
    }
    audio.srcObject = stream;
  };
  return peer;
}

micButton.addEventListener("click", async () => {
  if (!micEnabled) {
    try {
      micStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false });
    } catch (error) {
      micDetail.textContent = "فشل الوصول إلى الميكروفون.";
      return;
    }
    micEnabled = true;
  } else {
    micStream?.getTracks().forEach(track => {
      track.enabled = false;
      track.stop();
    });
    micStream = null;
    micEnabled = false;
  }
  micIcon.classList.toggle("on", micEnabled);
  micIcon.classList.toggle("off", !micEnabled);
  micTitle.textContent = micEnabled ? "الميكروفون مفتوح" : "الميكروفون مغلق";
  micDetail.textContent = micEnabled ? "صوتك مسموع للاعبين القريبين" : "اضغط الزر لتفعيل الصوت";
  micButtonText.textContent = micEnabled ? "إغلاق الميكروفون" : "فتح الميكروفون";
  micButton.classList.toggle("off", !micEnabled);
  if (socket) socket.emit("mic_state", { micEnabled });
  if (micEnabled) {
    for (const peer of peers.values()) {
      const [track] = micStream.getAudioTracks();
      const sender = peer.getSenders().find(item => item.track?.kind === "audio");
      if (sender) await sender.replaceTrack(track);
      else peer.addTrack(track, micStream);
    }
  } else {
    for (const peer of peers.values()) {
      peer.getSenders().forEach(sender => {
        if (sender.track?.kind === "audio") sender.track.enabled = false;
      });
    }
  }
});

setInterval(async () => {
  if (!me?.placeId) return;
  const response = await fetch("/api/presence");
  if (!response.ok) return;
  const data = await response.json();
  const entries = Object.entries(data.users || {});
  nearbyCount.textContent = String(entries.length);
  nearbyList.innerHTML = "";
  for (const [userId, position] of entries) {
    if (userId === me.robloxUserId) continue;
    const person = document.createElement("div");
    person.className = "person";
    const micOn = micStates.get(userId) === true;
    person.innerHTML = `<div class="person-dot">${micOn ? "MIC" : "OFF"}</div><div><strong>Roblox ${userId}</strong><small>${micOn ? "الميكروفون مفتوح" : "الميكروفون مغلق"}</small></div>`;
    nearbyList.appendChild(person);
  }
}, 2000);

loadMe().then(current => {
  if (current.placeId) {
    micButton.disabled = false;
    linkStatus.textContent = "تم الربط ضبط";
  }
});

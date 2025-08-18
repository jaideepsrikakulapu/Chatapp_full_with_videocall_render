// src/components/VideoCall.jsx
import React, { useEffect, useRef, useState, useMemo } from "react";
import { useParams, useNavigate } from "react-router-dom";
import { io } from "socket.io-client";
import "./videoCall.css";

const SERVER_URL = "http://localhost:5000";
const ICE_SERVERS = [{ urls: ["stun:stun1.l.google.com:19302", "stun:stun2.l.google.com:19302"] }];
const reactionsList = ["👍", "❤️", "😂", "😮", "😢", "👏"];

const VideoCall = (props) => {
  // Accept roomId via props or route (/call/:roomId)
  const params = useParams();
  const roomId = props.roomId || params.roomId;

  const navigate = useNavigate();

  // Sockets & WebRTC
  const socketRef = useRef(null);
  const peerConnections = useRef({}); // { [peerId]: RTCPeerConnection }
  const localStreamRef = useRef(null);
  const screenStreamRef = useRef(null);

  // UI / State
  const localVideoRef = useRef(null);
  const [remoteStreams, setRemoteStreams] = useState({}); // { [peerId]: MediaStream }
  const [micOn, setMicOn] = useState(true);
  const [cameraOn, setCameraOn] = useState(true);
  const [isScreenSharing, setIsScreenSharing] = useState(false);
  const [reactions, setReactions] = useState([]);
  const reactionIdCounter = useRef(0);

  // --- Lifecycle: join/leave room ---
  useEffect(() => {
    if (!roomId) {
      alert("No roomId provided.");
      navigate("/");
      return;
    }

    let mounted = true;

    (async () => {
      // 1) Capture local media before joining signaling room
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
        if (!mounted) return;
        localStreamRef.current = stream;
        if (localVideoRef.current) localVideoRef.current.srcObject = stream;
      } catch (err) {
        console.error(err);
        alert("Could not access camera/microphone. Check permissions and try again.");
        return;
      }

      // 2) Connect socket and join call AFTER we have tracks
      socketRef.current = io(SERVER_URL);

      // Join the room
      socketRef.current.emit("join-call", { roomId });

      // Existing users (we are the newcomer -> create offers to each)
      socketRef.current.on("all-users", async (users) => {
        for (const userId of users) {
          if (userId !== socketRef.current.id) {
            await ensurePeerConnection(userId);
            await makeOfferTo(userId);
          }
        }
      });

      // A user joins after us (we are the callee -> wait for their offer)
      socketRef.current.on("user-joined", async (userId) => {
        if (userId !== socketRef.current.id) {
          await ensurePeerConnection(userId);
          // DO NOT create an offer here; wait for their offer
        }
      });

      // A user leaves -> clean up their PC and stream
      socketRef.current.on("user-left", (userId) => {
        cleanupPeer(userId);
      });

      // WebRTC signaling
      socketRef.current.on("webrtc-offer", async ({ from, offer }) => {
        try {
          const pc = await ensurePeerConnection(from);
          await pc.setRemoteDescription(new RTCSessionDescription(offer));
          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          socketRef.current.emit("webrtc-answer", { to: from, answer });
        } catch (e) {
          console.error("Error handling offer:", e);
        }
      });

      socketRef.current.on("webrtc-answer", async ({ from, answer }) => {
        const pc = peerConnections.current[from];
        if (!pc) return;
        try {
          await pc.setRemoteDescription(new RTCSessionDescription(answer));
        } catch (e) {
          console.error("Error handling answer:", e);
        }
      });

      socketRef.current.on("webrtc-ice-candidate", async ({ from, candidate }) => {
        const pc = peerConnections.current[from];
        if (!pc || !candidate) return;
        try {
          await pc.addIceCandidate(new RTCIceCandidate(candidate));
        } catch (e) {
          console.error("ICE candidate error:", e);
        }
      });

      // Reactions
      socketRef.current.on("send-reaction", ({ from, reaction }) => {
        bubbleReaction(from, reaction);
      });
    })();

    // Cleanup on unmount
    return () => {
      mounted = false;
      try {
        socketRef.current?.emit("leave-call", { roomId });
      } catch {}
      socketRef.current?.disconnect();

      Object.values(peerConnections.current).forEach((pc) => pc.close());
      peerConnections.current = {};

      setRemoteStreams({});
      localStreamRef.current?.getTracks().forEach((t) => t.stop());
      localStreamRef.current = null;
      screenStreamRef.current?.getTracks().forEach((t) => t.stop());
      screenStreamRef.current = null;
    };
  }, [roomId, navigate]);

  // --- Helpers: WebRTC peer creation / negotiation ---
  const ensurePeerConnection = async (peerId) => {
    if (peerConnections.current[peerId]) return peerConnections.current[peerId];

    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS, iceCandidatePoolSize: 10 });
    peerConnections.current[peerId] = pc;

    // Add local tracks (camera OR screen) to the new connection
    if (localStreamRef.current) {
      localStreamRef.current.getTracks().forEach((track) => pc.addTrack(track, localStreamRef.current));
    }

    // Remote media handling
    pc.ontrack = (event) => {
      const [stream] = event.streams;
      setRemoteStreams((prev) => ({ ...prev, [peerId]: stream }));
    };

    // ICE candidates
    pc.onicecandidate = (event) => {
      if (event.candidate) {
        socketRef.current?.emit("webrtc-ice-candidate", { to: peerId, candidate: event.candidate });
      }
    };

    // Connection state
    pc.onconnectionstatechange = async () => {
      const st = pc.connectionState;
      if (st === "failed") {
        try {
          const offer = await pc.createOffer({ iceRestart: true });
          await pc.setLocalDescription(offer);
          socketRef.current?.emit("webrtc-offer", { to: peerId, offer });
        } catch (e) {
          console.warn("ICE restart failed:", e);
        }
      }
      if (st === "disconnected" || st === "closed") {
        cleanupPeer(peerId);
      }
    };

    return pc;
  };

  const makeOfferTo = async (peerId) => {
    const pc = await ensurePeerConnection(peerId);
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    socketRef.current?.emit("webrtc-offer", { to: peerId, offer });
  };

  const cleanupPeer = (peerId) => {
    const pc = peerConnections.current[peerId];
    if (pc) {
      try { pc.close(); } catch {}
      delete peerConnections.current[peerId];
    }
    setRemoteStreams((prev) => {
      const copy = { ...prev };
      delete copy[peerId];
      return copy;
    });
  };

  // --- Media controls ---
  const replaceTrackForAll = (newTrack) => {
    Object.values(peerConnections.current).forEach((pc) => {
      const sender = pc.getSenders().find((s) => s.track && s.track.kind === newTrack.kind);
      sender?.replaceTrack(newTrack);
    });
  };

  const startScreenShare = async () => {
    if (isScreenSharing) return stopScreenShare();
    try {
      const screenStream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
      screenStreamRef.current = screenStream;
      const screenTrack = screenStream.getVideoTracks()[0];
      replaceTrackForAll(screenTrack);
      if (localVideoRef.current) localVideoRef.current.srcObject = screenStream;
      setIsScreenSharing(true);
      screenTrack.onended = stopScreenShare;
    } catch {
      alert("Failed to start screen sharing.");
    }
  };

  const stopScreenShare = () => {
    screenStreamRef.current?.getTracks().forEach((t) => t.stop());
    screenStreamRef.current = null;
    const camTrack = localStreamRef.current?.getVideoTracks()[0];
    if (camTrack) replaceTrackForAll(camTrack);
    if (localVideoRef.current) localVideoRef.current.srcObject = localStreamRef.current;
    setIsScreenSharing(false);
  };

  const toggleMic = () => {
    localStreamRef.current?.getAudioTracks().forEach((t) => (t.enabled = !t.enabled));
    const enabled = localStreamRef.current?.getAudioTracks()?.[0]?.enabled ?? false;
    setMicOn(enabled);
  };

  const toggleCamera = () => {
    localStreamRef.current?.getVideoTracks().forEach((t) => (t.enabled = !t.enabled));
    const enabled = localStreamRef.current?.getVideoTracks()?.[0]?.enabled ?? false;
    setCameraOn(enabled);
  };

  const leaveCall = () => {
    try {
      socketRef.current?.emit("leave-call", { roomId });
    } catch {}
    socketRef.current?.disconnect();

    Object.values(peerConnections.current).forEach((pc) => pc.close());
    peerConnections.current = {};
    setRemoteStreams({});

    localStreamRef.current?.getTracks().forEach((t) => t.stop());
    localStreamRef.current = null;
    screenStreamRef.current?.getTracks().forEach((t) => t.stop());
    screenStreamRef.current = null;

    navigate("/");
  };

  // --- Reactions ---
  const bubbleReaction = (_from, reaction) => {
    const id = reactionIdCounter.current++;
    setReactions((prev) => [...prev, { id, reaction }]);
    setTimeout(() => {
      setReactions((prev) => prev.filter((r) => r.id !== id));
    }, 2000);
  };

  const sendReaction = (reaction) => {
    socketRef.current?.emit("send-reaction", { roomId, reaction });
    bubbleReaction(socketRef.current?.id, reaction);
  };

  // --- Layout helpers ---
  const participantsCount = 1 + Object.keys(remoteStreams).length;
  const gridTemplate = useMemo(() => {
    // Simple auto-fit grid for N participants
    return `repeat(auto-fit, minmax(260px, 1fr))`;
  }, [participantsCount]);

  return (
    <div className="video-call">
      {/* Top bar */}
      <div className="topbar">
        <div className="room-pill">Room: {roomId}</div>
      </div>

      {/* Grid */}
      <div className="video-grid" style={{ gridTemplateColumns: gridTemplate }}>
        {/* Local */}
        <div className="video-box">
          <video
            ref={localVideoRef}
            autoPlay
            muted
            playsInline
            className={`video-frame ${cameraOn ? "" : "off"}`}
          />
          <h4>You {isScreenSharing ? "(Screen)" : ""}</h4>
        </div>

        {/* Remotes */}
        {Object.entries(remoteStreams).map(([peerId, stream], idx) => (
          <div key={peerId} className="video-box">
            {stream ? (
              <video
                autoPlay
                playsInline
                ref={(el) => {
                  if (el && el.srcObject !== stream) el.srcObject = stream;
                }}
                className="video-frame"
              />
            ) : (
              <div className="video-placeholder">
                <div className="loader" />
              </div>
            )}
            <h4>User {idx + 1}</h4>
          </div>
        ))}
      </div>

      {/* Reaction popups */}
      <div className="reaction-popups">
        {reactions.map(({ id, reaction }) => (
          <div key={id} className="reaction-bubble">
            {reaction}
          </div>
        ))}
      </div>

      {/* Controls (Meet-like) */}
      <div className="controls">
        <button className="control-btn" onClick={toggleMic} title={micOn ? "Mute" : "Unmute"}>
          {micOn ? "🎙️" : "🔇"}
        </button>
        <button className="control-btn" onClick={toggleCamera} title={cameraOn ? "Camera off" : "Camera on"}>
          {cameraOn ? "📷" : "🚫"}
        </button>
        <button className="control-btn" onClick={startScreenShare} title={isScreenSharing ? "Stop share" : "Share screen"}>
          {isScreenSharing ? "🛑" : "📺"}
        </button>

        <div className="control-sep" />

        {reactionsList.map((r) => (
          <button key={r} className="control-btn" onClick={() => sendReaction(r)} title={`Send ${r}`}>
            {r}
          </button>
        ))}

        <div className="control-sep" />

        <button className="control-btn end" onClick={leaveCall} title="Leave">
          ❌
        </button>
      </div>
    </div>
  );
};

export default VideoCall;

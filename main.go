package main

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

var (
	port                   = getEnvAsInt("PORT", 8080)
	defaultSessionTTLSecs  = getEnvAsInt("DEFAULT_SESSION_TTL_SECONDS", 180)
	maxSessionTTLSecs      = getEnvAsInt("MAX_SESSION_TTL_SECONDS", 180)
	maxPayloadBytes        = getEnvAsInt("MAX_PAYLOAD_BYTES", 8192)
	maxQueueMessages       = getEnvAsInt("MAX_QUEUE_MESSAGES", 32)
	sessionSweepMs         = getEnvAsInt("SESSION_SWEEP_MS", 30000)
	// Each session can hold up to maxQueueMessages x maxPayloadBytes in memory, so the count is capped.
	maxSessions            = getEnvAsInt("MAX_SESSIONS", 1000)
	createPerMinutePerIP   = getEnvAsInt("CREATE_PER_MINUTE_PER_IP", 30)
	sendPerMinutePerIP     = getEnvAsInt("SEND_PER_MINUTE_PER_IP", 120)
	// Open Server-Sent Events streams: a car keeps one per QR code shown, plus a reply channel for mirroring.
	streamsPerIP           = getEnvAsInt("STREAMS_PER_IP", 8)
	maxStreams             = getEnvAsInt("MAX_STREAMS", 1000)
	// Cloudflare closes a proxied connection after about 100 s without data, so the stream sends a comment sooner.
	streamHeartbeat        = time.Duration(getEnvAsInt("STREAM_HEARTBEAT_SECONDS", 25)) * time.Second
	allowedOrigins         []string
	allowedOriginsIncludesAny bool
)

func getEnvAsInt(key string, fallback int) int {
	if val, ok := os.LookupEnv(key); ok {
		if intVal, err := strconv.Atoi(val); err == nil {
			return intVal
		}
	}
	return fallback
}

func init() {
	rawOrigins := os.Getenv("ALLOWED_ORIGINS")
	if strings.TrimSpace(rawOrigins) == "" {
		allowedOriginsIncludesAny = true
		allowedOrigins = []string{"*"}
		return
	}

	parts := strings.Split(rawOrigins, ",")
	for _, p := range parts {
		trimmed := strings.TrimSpace(p)
		if trimmed != "" {
			if trimmed == "*" {
				allowedOriginsIncludesAny = true
			}
			allowedOrigins = append(allowedOrigins, trimmed)
		}
	}
	if len(allowedOrigins) == 0 {
		allowedOriginsIncludesAny = true
		allowedOrigins = []string{"*"}
	}
}

type Message struct {
	ID        string      `json:"id"`
	CreatedAt int64       `json:"createdAt"`
	Payload   interface{} `json:"payload"`
}

type Session struct {
	sync.Mutex
	ReadToken   string
	WriteToken  string
	ExpiresAtMs int64
	Queue       []Message
	// Wake-up channel of the newest open stream, signalled on every send so it pushes the message at once.
	// Only the newest stream reads the queue: an older one may sit on a connection the client already left
	// (a proxy reports the close late) and would swallow the message. Nil while no stream is open.
	wake chan struct{}
}

// streamCounter caps open streams per client IP and in total; each one holds a connection and a goroutine.
type streamCounter struct {
	sync.Mutex
	total int
	perIP map[string]int
}

var streams = &streamCounter{perIP: make(map[string]int)}

func (c *streamCounter) acquire(ip string) bool {
	c.Lock()
	defer c.Unlock()
	if c.total >= maxStreams || c.perIP[ip] >= streamsPerIP {
		return false
	}
	c.total++
	c.perIP[ip]++
	return true
}

func (c *streamCounter) release(ip string) {
	c.Lock()
	defer c.Unlock()
	c.total--
	if c.perIP[ip]--; c.perIP[ip] <= 0 {
		delete(c.perIP, ip)
	}
}

var (
	sessions sync.Map
	limiter  = newRateLimiter()
)

// rateLimiter counts requests per client IP and action in fixed one-minute windows.
type rateLimiter struct {
	sync.Mutex
	windowStart int64
	counts      map[string]int
}

func newRateLimiter() *rateLimiter {
	return &rateLimiter{counts: make(map[string]int)}
}

func (l *rateLimiter) allow(key string, perMinute int) bool {
	l.Lock()
	defer l.Unlock()
	window := nowMs() / 60000
	if window != l.windowStart {
		l.windowStart = window
		l.counts = make(map[string]int)
	}
	l.counts[key]++
	return l.counts[key] <= perMinute
}

// clientIP is the caller's address. Behind the reverse proxy (a private or loopback peer) it trusts the proxy's
// X-Real-Ip / X-Forwarded-For; a direct public peer cannot spoof it.
func clientIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	if ip := net.ParseIP(host); ip != nil && (ip.IsLoopback() || ip.IsPrivate()) {
		if real := strings.TrimSpace(r.Header.Get("X-Real-Ip")); real != "" {
			return real
		}
		if forwarded := r.Header.Get("X-Forwarded-For"); forwarded != "" {
			return strings.TrimSpace(strings.Split(forwarded, ",")[0])
		}
	}
	return host
}

func tooManyRequests(w http.ResponseWriter) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Retry-After", "60")
	w.WriteHeader(http.StatusTooManyRequests)
	w.Write([]byte(`{"error":"Too many requests. Try again in a minute."}`))
}

func countSessions() int {
	count := 0
	sessions.Range(func(_, _ interface{}) bool {
		count++
		return true
	})
	return count
}

func tokensEqual(a, b string) bool {
	return subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}

func randomToken(bytes int) string {
	b := make([]byte, bytes)
	_, err := rand.Read(b)
	if err != nil {
		log.Printf("Error generating random token: %v", err)
		return ""
	}
	return base64.RawURLEncoding.EncodeToString(b)
}

func nowMs() int64 {
	return time.Now().UnixMilli()
}

func cleanupExpiredSessions() {
	for {
		time.Sleep(time.Duration(sessionSweepMs) * time.Millisecond)
		now := nowMs()
		sessions.Range(func(key, value interface{}) bool {
			sess := value.(*Session)
			if now > sess.ExpiresAtMs {
				sessions.Delete(key)
			}
			return true
		})
	}
}

func getSession(sessionID string) (*Session, int, string) {
	val, ok := sessions.Load(sessionID)
	if !ok {
		return nil, http.StatusNotFound, "Session not found."
	}
	sess := val.(*Session)

	if nowMs() > sess.ExpiresAtMs {
		sessions.Delete(sessionID)
		return nil, http.StatusGone, "Session expired."
	}

	return sess, 0, ""
}

func updateSession(sessionID string, sess *Session) {
	sessions.Store(sessionID, sess)
}

func corsMiddleware(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		origin := r.Header.Get("Origin")

		allowedOrigin := ""
		if allowedOriginsIncludesAny && origin != "" {
			allowedOrigin = origin
		} else if allowedOriginsIncludesAny {
			allowedOrigin = "*"
		} else if origin != "" {
			for _, o := range allowedOrigins {
				if o == origin {
					allowedOrigin = origin
					break
				}
			}
		}

		if allowedOrigin != "" {
			w.Header().Set("Access-Control-Allow-Origin", allowedOrigin)
		} else if !allowedOriginsIncludesAny && origin != "" {
			http.Error(w, `{"error":"Origin not allowed."}`, http.StatusForbidden)
			return
		}

		w.Header().Set("Vary", "Origin")
		w.Header().Set("Access-Control-Allow-Methods", "GET,POST,OPTIONS")
		w.Header().Set("Access-Control-Allow-Headers", "Content-Type")

		if r.Method == "OPTIONS" {
			w.WriteHeader(http.StatusNoContent)
			return
		}

		next(w, r)
	}
}

func handleCreateSession(w http.ResponseWriter, r *http.Request) {
	if r.Method != "POST" {
		http.Error(w, `{"error":"Method not allowed"}`, http.StatusMethodNotAllowed)
		return
	}

	if !limiter.allow("create:"+clientIP(r), createPerMinutePerIP) {
		tooManyRequests(w)
		return
	}
	if countSessions() >= maxSessions {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Retry-After", "60")
		w.WriteHeader(http.StatusServiceUnavailable)
		w.Write([]byte(`{"error":"Relay is busy. Try again in a minute."}`))
		return
	}

	var reqBody struct {
		TTLSeconds *float64 `json:"ttlSeconds"`
	}

	// Limit body read to avoid abuse
	r.Body = http.MaxBytesReader(w, r.Body, 32*1024)
	_ = json.NewDecoder(r.Body).Decode(&reqBody) // Ignore errors, use defaults if missing

	ttlSeconds := defaultSessionTTLSecs
	if reqBody.TTLSeconds != nil {
		val := int(*reqBody.TTLSeconds)
		if val < 30 {
			val = 30
		} else if val > maxSessionTTLSecs {
			val = maxSessionTTLSecs
		}
		ttlSeconds = val
	}

	sessionID := randomToken(12)
	readToken := randomToken(24)
	writeToken := randomToken(24)
	expiresAtMs := nowMs() + int64(ttlSeconds*1000)
	expiresAt := time.UnixMilli(expiresAtMs).UTC().Format(time.RFC3339Nano)

	sess := &Session{
		ReadToken:   readToken,
		WriteToken:  writeToken,
		ExpiresAtMs: expiresAtMs,
		Queue:       make([]Message, 0),
	}
	sessions.Store(sessionID, sess)

	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusCreated)
	json.NewEncoder(w).Encode(map[string]interface{}{
		"sessionId":  sessionID,
		"readToken":  readToken,
		"writeToken": writeToken,
		"expiresAt":  expiresAt,
		"ttlSeconds": ttlSeconds,
	})
}

func handleSendSession(w http.ResponseWriter, r *http.Request) {
	if r.Method != "POST" {
		http.Error(w, `{"error":"Method not allowed"}`, http.StatusMethodNotAllowed)
		return
	}
	
	if !limiter.allow("send:"+clientIP(r), sendPerMinutePerIP) {
		tooManyRequests(w)
		return
	}

	r.Body = http.MaxBytesReader(w, r.Body, int64(maxPayloadBytes) + 4096) // allow slightly more for struct

	var reqBody struct {
		SessionID  string      `json:"sessionId"`
		WriteToken string      `json:"writeToken"`
		Payload    interface{} `json:"payload"`
	}

	if err := json.NewDecoder(r.Body).Decode(&reqBody); err != nil {
		if strings.Contains(err.Error(), "http: request body too large") {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusRequestEntityTooLarge)
			w.Write([]byte(fmt.Sprintf(`{"error":"Payload too large (max %d bytes)."}`, maxPayloadBytes)))
			return
		}
		// If other errors, maybe bad json, we can proceed with empty fields and catch them below
	}

	sessionID := strings.TrimSpace(reqBody.SessionID)
	writeToken := strings.TrimSpace(reqBody.WriteToken)

	if sessionID == "" || writeToken == "" {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusBadRequest)
		w.Write([]byte(`{"error":"sessionId and writeToken are required."}`))
		return
	}

	sess, status, errMsg := getSession(sessionID)
	if sess == nil {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		json.NewEncoder(w).Encode(map[string]string{"error": errMsg})
		return
	}

	if !tokensEqual(writeToken, sess.WriteToken) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusUnauthorized)
		w.Write([]byte(`{"error":"Invalid write token."}`))
		return
	}

	payloadBytes, err := json.Marshal(reqBody.Payload)
	if err != nil || len(payloadBytes) > maxPayloadBytes {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusRequestEntityTooLarge)
		w.Write([]byte(fmt.Sprintf(`{"error":"Payload too large (max %d bytes)."}`, maxPayloadBytes)))
		return
	}

	sess.Lock()
	sess.Queue = append(sess.Queue, Message{
		ID:        randomToken(9),
		CreatedAt: nowMs(),
		Payload:   reqBody.Payload,
	})

	for len(sess.Queue) > maxQueueMessages {
		sess.Queue = sess.Queue[1:]
	}
	if sess.wake != nil {
		select {
		case sess.wake <- struct{}{}:
		default: // a wake-up is already pending
		}
	}
	sess.Unlock()

	// Important: sync.Map stores pointers here. We don't strictly need to re-store it, 
	// but keeping the logic clean.
	updateSession(sessionID, sess)  

	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusAccepted)
	json.NewEncoder(w).Encode(map[string]interface{}{
		"ok":      true,
		"queued":  len(sess.Queue),
	})
}

// takeMessages removes up to limit queued messages, oldest first.
func takeMessages(sess *Session, limit int) []Message {
	sess.Lock()
	defer sess.Unlock()
	return takeMessagesLocked(sess, limit)
}

// takeStreamMessages is takeMessages for a stream; ok is false once a newer stream took over the session.
func takeStreamMessages(sess *Session, wake chan struct{}, limit int) (messages []Message, ok bool) {
	sess.Lock()
	defer sess.Unlock()
	if sess.wake != wake {
		return nil, false
	}
	return takeMessagesLocked(sess, limit), true
}

func takeMessagesLocked(sess *Session, limit int) []Message {
	take := limit
	if take > len(sess.Queue) {
		take = len(sess.Queue)
	}
	messages := sess.Queue[:take]
	sess.Queue = sess.Queue[take:]
	return messages
}

// handleStreamSession pushes queued messages to the reader as Server-Sent Events ("data: {messages}") the moment
// they arrive, sends a heartbeat comment every streamHeartbeat, and ends with an "expired" event when the session
// expires. The read token travels in the query, because EventSource cannot send headers.
func handleStreamSession(w http.ResponseWriter, r *http.Request) {
	if r.Method != "GET" {
		http.Error(w, `{"error":"Method not allowed"}`, http.StatusMethodNotAllowed)
		return
	}
	query := r.URL.Query()
	sessionID := strings.TrimSpace(query.Get("sid"))
	readToken := strings.TrimSpace(query.Get("rt"))
	if sessionID == "" || readToken == "" {
		http.Error(w, `{"error":"sid and rt are required."}`, http.StatusBadRequest)
		return
	}
	sess, status, errMsg := getSession(sessionID)
	if sess == nil {
		http.Error(w, fmt.Sprintf(`{"error":%q}`, errMsg), status)
		return
	}
	if !tokensEqual(readToken, sess.ReadToken) {
		http.Error(w, `{"error":"Invalid read token."}`, http.StatusUnauthorized)
		return
	}
	ip := clientIP(r)
	if !streams.acquire(ip) {
		tooManyRequests(w)
		return
	}
	defer streams.release(ip)

	controller := http.NewResponseController(w)
	// The server's WriteTimeout would cut a long stream: each write gets its own short deadline instead.
	write := func(chunk string) bool {
		_ = controller.SetWriteDeadline(time.Now().Add(10 * time.Second))
		if _, err := w.Write([]byte(chunk)); err != nil {
			return false
		}
		return controller.Flush() == nil
	}

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)
	if !write(": connected\n\n") {
		return
	}

	// This stream takes the session over; closing the previous stream's channel ends that stream at once.
	wake := make(chan struct{}, 1)
	sess.Lock()
	if sess.wake != nil {
		close(sess.wake)
	}
	sess.wake = wake
	sess.Unlock()
	defer func() {
		sess.Lock()
		if sess.wake == wake {
			sess.wake = nil
		}
		sess.Unlock()
	}()

	heartbeat := time.NewTicker(streamHeartbeat)
	defer heartbeat.Stop()
	expiry := time.NewTimer(time.Until(time.UnixMilli(sess.ExpiresAtMs)))
	defer expiry.Stop()

	for {
		messages, ok := takeStreamMessages(sess, wake, 20)
		if !ok {
			return
		}
		if len(messages) > 0 {
			data, _ := json.Marshal(map[string]interface{}{"messages": messages})
			if !write("data: " + string(data) + "\n\n") {
				return
			}
			continue
		}
		select {
		case <-r.Context().Done():
			return
		case <-wake:
		case <-heartbeat.C:
			if !write(": ping\n\n") {
				return
			}
		case <-expiry.C:
			write("event: expired\ndata: {}\n\n")
			return
		}
	}
}

func handleReceiveSession(w http.ResponseWriter, r *http.Request) {
	if r.Method != "GET" {
		http.Error(w, `{"error":"Method not allowed"}`, http.StatusMethodNotAllowed)
		return
	}

	query := r.URL.Query()
	sessionID := strings.TrimSpace(query.Get("sid"))
	readToken := strings.TrimSpace(query.Get("rt"))

	limit := 20
	if rawLimit := query.Get("limit"); rawLimit != "" {
		if parsedLimit, err := strconv.Atoi(rawLimit); err == nil {
			if parsedLimit < 1 {
				parsedLimit = 1
			} else if parsedLimit > 20 {
				parsedLimit = 20
			}
			limit = parsedLimit
		}
	}

	if sessionID == "" || readToken == "" {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusBadRequest)
		w.Write([]byte(`{"error":"sid and rt are required."}`))
		return
	}

	sess, status, errMsg := getSession(sessionID)
	if sess == nil {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		json.NewEncoder(w).Encode(map[string]string{"error": errMsg})
		return
	}

	if !tokensEqual(readToken, sess.ReadToken) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusUnauthorized)
		w.Write([]byte(`{"error":"Invalid read token."}`))
		return
	}

	messages := takeMessages(sess, limit)

	updateSession(sessionID, sess)

	// Since Go json.Encoder might encode a nil slice as null, but JS expects [], let's force an empty slice
	if messages == nil {
		messages = make([]Message, 0)
	}

	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	json.NewEncoder(w).Encode(map[string]interface{}{
		"messages": messages,
	})
}

func main() {
	var staticRoot string
	flag.StringVar(&staticRoot, "static", ".", "Path to static files")
	flag.Parse()

	// Ensure static root is absolute or relative to pwd
	absStaticRoot, err := filepath.Abs(staticRoot)
	if err != nil {
		log.Fatal(err)
	}

	go cleanupExpiredSessions()

	mux := http.NewServeMux()

	mux.HandleFunc("/api/relay/session/create", corsMiddleware(handleCreateSession))
	mux.HandleFunc("/api/relay/session/send", corsMiddleware(handleSendSession))
	mux.HandleFunc("/api/relay/session/receive", corsMiddleware(handleReceiveSession))
	mux.HandleFunc("/api/relay/session/stream", corsMiddleware(handleStreamSession))

	fs := http.FileServer(http.Dir(absStaticRoot))
	
	// Try to match exact file, and fallback to index.html for unknown routes if it's SPA
	// since express app.use(express.static) serves files, and the following app.get('/') and app.use() handle 404s/index
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		cleanPath := filepath.Clean(r.URL.Path)
		path := filepath.Join(absStaticRoot, cleanPath)

		// Prevent path traversal to directories outside absStaticRoot
		if !strings.HasPrefix(path, absStaticRoot) || (len(path) > len(absStaticRoot) && path[len(absStaticRoot)] != filepath.Separator) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusForbidden)
			w.Write([]byte(`{"error":"Forbidden."}`))
			return
		}

		// Prevent access to sensitive files: any hidden path segment (.git/, .claude/, .env), Go sources and docs
		baseName := filepath.Base(path)
		hiddenSegment := false
		for _, segment := range strings.Split(filepath.ToSlash(cleanPath), "/") {
			if strings.HasPrefix(segment, ".") && segment != "." {
				hiddenSegment = true
				break
			}
		}
		if hiddenSegment || strings.HasSuffix(baseName, ".go") || strings.HasSuffix(baseName, ".mod") || strings.HasSuffix(baseName, ".md") {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusForbidden)
			w.Write([]byte(`{"error":"Access denied."}`))
			return
		}

		// Security headers on every page and file, including the index.html fallback
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("X-Frame-Options", "SAMEORIGIN")
		w.Header().Set("Content-Security-Policy", "frame-ancestors 'self'")

		fileInfo, err := os.Stat(path)

		if os.IsNotExist(err) || fileInfo.IsDir() {
			// If asking for root / -> go to index.html
			if cleanPath == "/" || cleanPath == "\\" || cleanPath == "." {
				w.Header().Set("Cache-Control", "no-cache")
				http.ServeFile(w, r, filepath.Join(absStaticRoot, "index.html"))
				return
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusNotFound)
			w.Write([]byte(`{"error":"Not found."}`))
			return
		}

		// Caching headers for static files. HTML, JS and CSS are revalidated on every load (a 304 when unchanged),
		// so a deploy reaches the car at once: these files are ES modules without versioned names, and a cached
		// max-age (raised to 4 hours by Cloudflare's Browser Cache TTL) kept old code running after deploys.
		switch strings.ToLower(filepath.Ext(path)) {
		case ".html", ".js", ".css":
			w.Header().Set("Cache-Control", "no-cache")
		default:
			// Icons and images change rarely: cache them for 1 hour
			w.Header().Set("Cache-Control", "public, max-age=3600")
		}
		
		fs.ServeHTTP(w, r)
	})

	fmt.Printf("[relay] listening on :%d\n", port)
	fmt.Printf("[relay] allowed origins: %s\n", strings.Join(allowedOrigins, ", "))

	srv := &http.Server{
		Addr:         fmt.Sprintf(":%d", port),
		Handler:      mux,
		ReadTimeout:  10 * time.Second,
		WriteTimeout: 15 * time.Second,
		IdleTimeout:  30 * time.Second,
	}

	log.Fatal(srv.ListenAndServe())
}

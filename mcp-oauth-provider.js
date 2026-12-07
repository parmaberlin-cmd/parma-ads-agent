const { randomBytes, createHash, createCipheriv, createDecipheriv } = require('node:crypto');
const { InvalidGrantError, InvalidTokenError, InvalidRequestError, InvalidScopeError } = require('@modelcontextprotocol/sdk/server/auth/errors.js');

const opaque = () => randomBytes(32).toString('base64url');
const hash = value => createHash('sha256').update(value).digest('hex');
const challenge = value => createHash('sha256').update(value).digest('base64url');
const COOKIE = '__Host-parma-mcp-flow';
const COOKIE_OPTIONS = { secure: true, httpOnly: true, sameSite: 'lax', path: '/', maxAge: 600000 };
const credential = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);

class ParmaOAuthProvider {
  constructor({ config, store, google, now = () => Date.now() }) {
    this.config = config;
    this.store = store;
    this.google = google;
    this.now = now;
    // Pending browser flows and authorization codes must survive a process restart.
    // They are encrypted before entering the integrity-protected token store.
    this.sealKey = createHash('sha256').update(`parma-mcp-oauth-state\0${config.storeKey}`).digest();
    this.clientsStore = { getClient: async id => id === config.clientId ? {
      client_id: config.clientId, client_secret: config.clientSecret,
      client_name: 'Parma private ChatGPT connector', redirect_uris: [config.redirectUri],
      token_endpoint_auth_method: 'client_secret_post', grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'], scope: 'parma.read',
    } : undefined };
  }
  checkClient(client) {
    if (client?.client_id !== this.config.clientId) throw new InvalidGrantError('Invalid grant');
  }
  checkResource(resource) {
    if (resource?.href !== this.config.resource) throw new InvalidRequestError('Invalid resource');
  }
  checkScopes(scopes) {
    if (!Array.isArray(scopes) || scopes.length !== 1 || scopes[0] !== 'parma.read') throw new InvalidScopeError('Only parma.read is supported');
  }
  oauth(state) {
    if (state.oauth === undefined) state.oauth = { pending: {}, codes: {} };
    if (!state.oauth || typeof state.oauth !== 'object' || Array.isArray(state.oauth) ||
        !state.oauth.pending || typeof state.oauth.pending !== 'object' || Array.isArray(state.oauth.pending) ||
        !state.oauth.codes || typeof state.oauth.codes !== 'object' || Array.isArray(state.oauth.codes)) {
      throw new Error('Invalid MCP OAuth state');
    }
    return state.oauth;
  }
  seal(kind, key, row) {
    const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', this.sealKey, iv);
    cipher.setAAD(Buffer.from(`${kind}:${key}`));
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(row)), cipher.final()]);
    return { version: 1, iv: iv.toString('base64url'), ciphertext: ciphertext.toString('base64url'),
      tag: cipher.getAuthTag().toString('base64url') };
  }
  open(kind, key, sealed) {
    try {
      if (!sealed || sealed.version !== 1 || typeof sealed.iv !== 'string' ||
          typeof sealed.ciphertext !== 'string' || typeof sealed.tag !== 'string') throw new Error('shape');
      const decipher = createDecipheriv('aes-256-gcm', this.sealKey, Buffer.from(sealed.iv, 'base64url'));
      decipher.setAAD(Buffer.from(`${kind}:${key}`));
      decipher.setAuthTag(Buffer.from(sealed.tag, 'base64url'));
      const row = JSON.parse(Buffer.concat([
        decipher.update(Buffer.from(sealed.ciphertext, 'base64url')), decipher.final(),
      ]).toString('utf8'));
      if (!row || typeof row !== 'object' || Array.isArray(row) || !Number.isFinite(row.expires)) throw new Error('row');
      return row;
    } catch {
      throw new Error('Invalid MCP OAuth state');
    }
  }
  cleanup(state) {
    const oauth = this.oauth(state);
    for (const kind of ['pending', 'codes']) {
      for (const [key, sealed] of Object.entries(oauth[kind])) {
        if (this.open(kind, key, sealed).expires <= this.now()) delete oauth[kind][key];
      }
    }
    if (Object.keys(oauth.pending).length + Object.keys(oauth.codes).length >= 250) {
      throw new InvalidRequestError('Too many pending requests');
    }
    return oauth;
  }
  async authorize(client, params, res) {
    this.checkClient(client);
    this.checkResource(params.resource);
    this.checkScopes(params.scopes);
    if (params.redirectUri !== this.config.redirectUri || !credential(params.codeChallenge) ||
        typeof params.state !== 'string' || !params.state || params.state.length > 1024) {
      throw new InvalidRequestError('Invalid authorization request');
    }
    const persisted = this.store.snapshot(), oauth = this.cleanup(persisted);
    const state = opaque(), cookie = opaque(), nonce = opaque(), verifier = opaque();
    const key = hash(state);
    oauth.pending[key] = this.seal('pending', key, {
      state: params.state, redirectUri: params.redirectUri, clientId: client.client_id,
      codeChallenge: params.codeChallenge, resource: params.resource.href,
      cookieHash: hash(cookie), nonce, verifier, stage: 'google', expires: this.now() + 600000,
      offerPerformanceReport: this.config.performanceReportEnabled === true,
    });
    this.store.save(persisted); // Persist before sending the browser away; failure never starts a flow.
    res.cookie(COOKIE, cookie, COOKIE_OPTIONS);
    res.redirect(this.google.generateAuthUrl({
      scope: ['openid', 'email'], state, nonce, code_challenge: challenge(verifier),
      code_challenge_method: 'S256', prompt: 'select_account', access_type: 'online',
    }));
  }
  flow(persisted, state, cookie, stage) {
    if (!credential(state) || !credential(cookie)) throw new InvalidGrantError('Invalid authorization session');
    const key = hash(state), sealed = this.oauth(persisted).pending[key];
    const row = sealed && this.open('pending', key, sealed);
    if (!row || row.expires <= this.now() || row.cookieHash !== hash(cookie) || row.stage !== stage) {
      throw new InvalidGrantError('Invalid authorization session');
    }
    return { key, row };
  }
  async finishGoogle({ state, cookie, code }) {
    const persisted = this.store.snapshot(), { key, row } = this.flow(persisted, state, cookie, 'google');
    if (typeof code !== 'string' || !code || code.length > 4096) throw new InvalidGrantError('Invalid Google response');
    row.stage = 'verifying'; // Consume callback before the async token exchange, preventing races/replay.
    this.oauth(persisted).pending[key] = this.seal('pending', key, row);
    this.store.save(persisted);
    try {
      const { tokens } = await this.google.getToken({ code, codeVerifier: row.verifier, redirect_uri: this.config.googleCallback });
      const ticket = await this.google.verifyIdToken({ idToken: tokens.id_token, audience: this.config.googleClientId });
      const identity = ticket.getPayload();
      if (!identity || identity.email_verified !== true || identity.email !== this.config.ownerEmail ||
          identity.nonce !== row.nonce || typeof identity.sub !== 'string' || !identity.sub ||
          !['accounts.google.com', 'https://accounts.google.com'].includes(identity.iss) ||
          identity.aud !== this.config.googleClientId || !Number.isFinite(identity.exp) || identity.exp * 1000 <= this.now()) {
        throw new InvalidGrantError('Owner identity verification failed');
      }
      const current = this.store.snapshot(), active = this.flow(current, state, cookie, 'verifying').row;
      active.subject = identity.sub;
      active.csrf = opaque();
      active.stage = 'consent';
      delete active.verifier;
      delete active.nonce;
      this.oauth(current).pending[key] = this.seal('pending', key, active);
      this.store.save(current);
      return { csrf: active.csrf, offerPerformanceReport: active.offerPerformanceReport === true };
    } catch {
      try {
        const failed = this.store.snapshot(), oauth = this.oauth(failed);
        if (oauth.pending[key]) { delete oauth.pending[key]; this.store.save(failed); }
      } catch { /* Fail closed; an unusable verifying record expires after ten minutes. */ }
      throw new InvalidGrantError('Owner identity verification failed');
    }
  }
  consent({ state, cookie, csrf, approved, performanceReport = false }) {
    const persisted = this.store.snapshot(), { key, row } = this.flow(persisted, state, cookie, 'consent');
    if (!credential(csrf) || row.csrf !== csrf) throw new InvalidGrantError('Invalid consent');
    const oauth = this.oauth(persisted);
    delete oauth.pending[key];
    const destination = new URL(row.redirectUri);
    destination.searchParams.set('state', row.state);
    destination.searchParams.set('iss', this.config.issuer);
    if (!approved) {
      this.store.save(persisted);
      destination.searchParams.set('error', 'access_denied');
      return destination.href;
    }
    const code = opaque();
    const codeKey = hash(code);
    oauth.codes[codeKey] = this.seal('codes', codeKey, { ...row,
      performanceReport: row.offerPerformanceReport === true && performanceReport === true, expires: this.now() + 60000 });
    this.store.save(persisted);
    destination.searchParams.set('code', code);
    return destination.href;
  }
  authorizationCode(client, code) {
    this.checkClient(client);
    if (!credential(code)) throw new InvalidGrantError('Invalid grant');
    const persisted = this.store.snapshot(), key = hash(code), sealed = this.oauth(persisted).codes[key];
    const row = sealed && this.open('codes', key, sealed);
    if (!row || row.clientId !== client.client_id || row.expires <= this.now()) throw new InvalidGrantError('Invalid grant');
    return row;
  }
  async challengeForAuthorizationCode(client, code) { return this.authorizationCode(client, code).codeChallenge; }
  async exchangeAuthorizationCode(client, code, verifier, redirectUri, resource) {
    this.checkClient(client);
    if (!credential(code)) throw new InvalidGrantError('Invalid grant');
    const persisted = this.store.snapshot(), key = hash(code), oauth = this.oauth(persisted);
    const row = oauth.codes[key] && this.open('codes', key, oauth.codes[key]);
    if (!row || row.clientId !== client.client_id || row.expires <= this.now()) throw new InvalidGrantError('Invalid grant');
    // PKCE is validated by the SDK token handler before this method is invoked.
    this.checkResource(resource);
    if (redirectUri !== row.redirectUri) throw new InvalidGrantError('Invalid grant');
    delete oauth.codes[key];
    return this.issue({ subject: row.subject, family: opaque(), familyExpires: this.now() + 30 * 86400000,
      performanceReport: row.performanceReport === true }, persisted);
  }
  validRecord(row, type) {
    return row && row.type === type && row.expires > this.now() &&
      row.clientId === this.config.clientId && row.ownerEmail === this.config.ownerEmail &&
      row.resource === this.config.resource && row.issuer === this.config.issuer && row.scope === 'parma.read' &&
      typeof row.subject === 'string' && row.subject.length > 0;
  }
  issue({ subject, family, familyExpires, performanceReport }, state = this.store.snapshot()) {
    for (const [key, row] of Object.entries(state.tokens)) if (row.expires <= this.now()) delete state.tokens[key];
    if (Object.keys(state.tokens).length > 2000) throw new InvalidGrantError('Authorization capacity reached');
    const access = opaque(), refresh = opaque();
    const common = { subject, family, familyExpires, clientId: this.config.clientId, ownerEmail: this.config.ownerEmail,
      resource: this.config.resource, issuer: this.config.issuer, scope: 'parma.read', performanceReport: performanceReport === true };
    state.tokens[hash(access)] = { ...common, type: 'access', expires: Math.min(this.now() + 3600000, familyExpires) };
    state.tokens[hash(refresh)] = { ...common, type: 'refresh', expires: familyExpires, used: false };
    this.store.save(state); // Persist before returning tokens; failure never grants access.
    return { access_token: access, refresh_token: refresh, token_type: 'Bearer',
      expires_in: Math.floor((state.tokens[hash(access)].expires - this.now()) / 1000), scope: 'parma.read' };
  }
  async exchangeRefreshToken(client, token, scopes, resource) {
    this.checkClient(client);
    this.checkResource(resource);
    if (scopes !== undefined) this.checkScopes(scopes);
    if (!credential(token)) throw new InvalidGrantError('Invalid grant');
    const state = this.store.snapshot(), row = state.tokens[hash(token)];
    if (!this.validRecord(row, 'refresh')) throw new InvalidGrantError('Invalid grant');
    if (row.used) {
      for (const [key, other] of Object.entries(state.tokens)) if (other.family === row.family) delete state.tokens[key];
      this.store.save(state);
      throw new InvalidGrantError('Refresh token replay; reconnect');
    }
    row.used = true;
    // One current access token per refresh family; old refresh hashes remain replay tombstones.
    for (const [key, other] of Object.entries(state.tokens)) if (other.family === row.family && other.type === 'access') delete state.tokens[key];
    return this.issue(row, state);
  }
  async verifyAccessToken(token) {
    if (!credential(token)) throw new InvalidTokenError('Invalid token');
    const row = this.store.snapshot().tokens[hash(token)];
    if (!this.validRecord(row, 'access')) throw new InvalidTokenError('Invalid token');
    return { token, clientId: row.clientId, scopes: ['parma.read'], expiresAt: row.expires / 1000,
      resource: new URL(row.resource), extra: { subject: row.subject, performanceReport: row.performanceReport === true } };
  }
  async revokeToken(client, { token }) {
    this.checkClient(client);
    if (!credential(token)) return;
    const state = this.store.snapshot(), row = state.tokens[hash(token)];
    if (!row || row.clientId !== client.client_id) return;
    for (const [key, other] of Object.entries(state.tokens)) if (other.family === row.family) delete state.tokens[key];
    this.store.save(state);
  }
}

module.exports = { ParmaOAuthProvider, COOKIE, COOKIE_OPTIONS, hash, challenge };

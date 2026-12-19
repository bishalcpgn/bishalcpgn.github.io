/* tools/cosign.js: owner tools (security). cosign generate-key-pair, sign (key and keyless with a
 * simulated OIDC flow), verify, attest, verify-attestation, tree, triangulate, public-key, version.
 * Signatures and attestations are stored in KubeSim.registry (docker.js). */
(function () {
  'use strict';

  var KS = globalThis.KubeSim = globalThis.KubeSim || {};
  var U = KS.util;
  var T = KS.sectools;
  var VERSION = (KS.versions && KS.versions.cosign) || 'v3.0.2';
  var DEFAULT_IDENTITY = { subject: 'student@example.com', issuer: 'https://github.com/login/oauth' };
  var REKOR_LOG_ID = 'c0d23d6ad406973f9559f3ba2d1ca01f84147d8ffc5b8445c224f98b9591801d';
  var PREDICATE_TYPES = {
    custom: 'https://cosign.sigstore.dev/attestation/v1', slsaprovenance: 'https://slsa.dev/provenance/v0.2', slsaprovenance02: 'https://slsa.dev/provenance/v0.2',
    slsaprovenance1: 'https://slsa.dev/provenance/v1', spdx: 'https://spdx.dev/Document', spdxjson: 'https://spdx.dev/Document',
    cyclonedx: 'https://cyclonedx.org/bom', link: 'https://in-toto.io/Link/v1', vuln: 'https://cosign.sigstore.dev/attestation/vuln/v1',
    openvex: 'https://openvex.dev/ns',
  };
  var TERMS = [
    '',
    '\tThe sigstore service, hosted by sigstore a Series of LF Projects, LLC, is provided pursuant to the Hosted Project Tools Terms of Use, available at https://lfprojects.org/policies/hosted-project-tools-terms-of-use/.',
    '\tNote that if your submission includes personal data associated with this signed artifact, it will be part of an immutable record.',
    '\tThis may include the email address associated with the account with which you authenticate your contractual Agreement.',
    '\tThis information will be used for signing this artifact and will be stored in public transparency logs and cannot be removed later, and is subject to the Immutable Record notice at https://lfprojects.org/policies/hosted-project-tools-immutable-records/.',
    '',
    "By typing 'y', you attest that (1) you are not submitting the personal data of any other person; and (2) you understand and agree to the statement and the Agreement terms at the URLs listed above.",
  ];

  function fail(ctx, msg) {
    ctx.err('Error: ' + msg);
    ctx.err('main.go:69: error during command execution: ' + msg);
    return 1;
  }

  /* ---------------- keys ---------------- */

  function wrap64(s) { return s.match(/.{1,64}/g).join('\n'); }
  function pubBody(text) { return String(text).replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, ''); }
  function keyIdOf(pubText) { return U.hexDigest('cosign-pub:' + pubBody(pubText), 40); }

  function makeKeyPair(seed, password) {
    var rng = U.rng('cosign-key:' + seed);
    var raw = 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE' + U.b64encode(rng.hex(48)).replace(/=+$/, '').slice(0, 52) + 'Zq';
    var pub = '-----BEGIN PUBLIC KEY-----\n' + wrap64(raw + '==') + '\n-----END PUBLIC KEY-----\n';
    var secret = U.b64encode(JSON.stringify({ k: pubBody(pub), h: U.hexDigest('pw:' + password + ':' + pubBody(pub), 32) }));
    var env = {
      kdf: { name: 'scrypt', params: { N: 65536, r: 8, p: 1 }, salt: U.b64encode(rng.hex(16)) },
      cipher: { name: 'nacl/secretbox', nonce: U.b64encode(rng.hex(12)) }, ciphertext: secret,
    };
    var priv = '-----BEGIN ENCRYPTED SIGSTORE PRIVATE KEY-----\n' + wrap64(U.b64encode(JSON.stringify(env))) + '\n-----END ENCRYPTED SIGSTORE PRIVATE KEY-----\n';
    return { pub: pub, priv: priv };
  }

  // Returns { ok, pub } or { error }.
  function openPrivateKey(text, password) {
    try {
      var env = JSON.parse(U.b64decode(pubBody(text)));
      var inner = JSON.parse(U.b64decode(env.ciphertext));
      if (inner.h !== U.hexDigest('pw:' + password + ':' + inner.k, 32)) return { error: 'decrypt: encrypted: decryption failed' };
      return { ok: true, keyId: U.hexDigest('cosign-pub:' + inner.k, 40), pub: '-----BEGIN PUBLIC KEY-----\n' + wrap64(inner.k) + '\n-----END PUBLIC KEY-----\n' };
    } catch (e) {
      return { error: 'unsupported pem type: ' + ((/-----BEGIN ([A-Z ]+)-----/.exec(text) || [])[1] || 'unknown') };
    }
  }

  async function password(ctx, prompt) {
    if (ctx.env && ctx.env.COSIGN_PASSWORD !== undefined) return ctx.env.COSIGN_PASSWORD;
    return String(await ctx.read(prompt, { secret: true }) || '');
  }

  /* ---------------- image references ---------------- */

  function resolveImage(ctx, ref) {
    KS.registry.select(ctx.cluster);
    var p = KS.images.parseRef(ref);
    if (p.error) return { error: 'parsing reference: could not parse reference: ' + ref };
    var r = KS.registry.resolve(ref);
    if (!r) {
      var host = p.host === 'docker.io' ? 'index.docker.io' : p.host;
      if (KS.registry.hostKind(p.host) === 'unknown') return { error: 'Get "https://' + p.host + '/v2/": dial tcp: lookup ' + p.host + ': no such host' };
      return { error: 'GET https://' + host + '/v2/' + p.path + '/manifests/' + (p.digest && !p.explicitTag ? p.digest : p.tag) + ': MANIFEST_UNKNOWN: manifest unknown; map[Tag:' + (p.tag || '') + ']' };
    }
    return { p: p, r: r, repo: p.full === 'docker.io/' + p.path ? (p.host === 'docker.io' ? 'index.docker.io/' + p.path : p.full) : p.full, display: p.repo };
  }

  function canWrite(ctx, p) {
    if (p.host === 'docker.io' && /^library\//.test(p.path)) return false;
    var kind = KS.registry.hostKind(p.host);
    if (kind === 'open') return true;
    if (kind === 'auth') return KS.docker.loggedIn(ctx, p.host);
    return false;
  }

  function unauthorized(p, digest, suffix) {
    var host = p.host === 'docker.io' ? 'index.docker.io' : p.host;
    return 'PUT https://' + host + '/v2/' + p.path + '/manifests/' + digest.replace(':', '-') + '.' + suffix +
      ': UNAUTHORIZED: authentication required; [map[Action:pull Class: Name:' + p.path + ' Type:repository] map[Action:push Class: Name:' + p.path + ' Type:repository]]';
  }

  function tagWarning(ctx, ref, p) {
    if (p.digest) return;
    ctx.err('WARNING: Image reference ' + ref + ' uses a tag, not a digest, to identify the image to sign.');
    ctx.err('    This can lead you to sign a different image than the intended one. Please use a');
    ctx.err('    digest (example.com/ubuntu@sha256:abc123...) rather than tag');
    ctx.err('    (example.com/ubuntu:latest) for the input to cosign. The ability to refer to');
    ctx.err('    images by tag will be removed in a future release.');
    ctx.err('');
  }

  /* ---------------- identity (keyless) ---------------- */

  function decodeJwt(token) {
    var parts = String(token).split('.');
    if (parts.length < 2) return null;
    try {
      var b = parts[1].replace(/-/g, '+').replace(/_/g, '/');
      while (b.length % 4) b += '=';
      var claims = JSON.parse(U.b64decode(b));
      return { subject: claims.email || claims.sub, issuer: claims.iss };
    } catch (e) { return null; }
  }

  async function keylessIdentity(ctx, flags, what) {
    var token = flags['identity-token'] || (ctx.env && ctx.env.SIGSTORE_ID_TOKEN);
    ctx.err('Generating ephemeral keys...');
    ctx.err('Retrieving signed certificate...');
    if (token) {
      var id = decodeJwt(token);
      if (!id || !id.subject || !id.issuer) return { error: what + ': getting signer: getting key from Fulcio: retrieving cert: oidc: malformed jwt: oidc: malformed jwt payload: illegal base64 data at input byte 0' };
      await ctx.sleep(500);
      ctx.err('Successfully verified SCT...');
      return id;
    }
    var rng = U.rng('oidc:' + T.now(ctx));
    var code = rng.hex(4).toUpperCase().replace(/[0-9]/g, function (d) { return 'BCDFGHJKLM'[d]; }) + '-' + rng.hex(4).toUpperCase().replace(/[0-9]/g, function (d) { return 'NPQRSTVWXZ'[d]; });
    ctx.err('Non-interactive mode detected, using device flow.');
    ctx.err('Enter the verification code ' + code + ' in your browser at: https://oauth2.sigstore.dev/auth/device?user_code=' + code);
    ctx.err('Code will be valid for 300 seconds');
    var ok = await ctx.sleep(3000);
    if (ok === false) return { error: what + ': getting signer: getting key from Fulcio: retrieving cert: oauth2: cannot fetch token: context canceled' };
    ctx.err('Token received!');
    ctx.err('Successfully verified SCT...');
    return { subject: DEFAULT_IDENTITY.subject, issuer: DEFAULT_IDENTITY.issuer };
  }

  async function confirmTerms(ctx, flags) {
    TERMS.forEach(function (l) { ctx.err(l); });
    if (flags.yes) return true;
    var answer = String(await ctx.read('Are you sure you would like to continue? [y/N] ') || '').trim().toLowerCase();
    return answer === 'y' || answer === 'yes';
  }

  // Shared by sign and attest: returns { signer } or { error } (already printed when cancelled).
  async function signer(ctx, flags, what) {
    var tlog = flags['tlog-upload'] !== false;
    if (flags.key) {
      var kf = T.readFile(ctx, flags.key);
      if (!kf.ok) return { error: what + ': getting signer: reading key: open ' + flags.key + ': no such file or directory' };
      var pw = await password(ctx, 'Enter password for private key: ');
      var opened = openPrivateKey(kf.text, pw);
      if (opened.error) return { error: what + ': getting signer: reading key: ' + opened.error };
      if (tlog && !(await confirmTerms(ctx, flags))) return { error: what + ': signing: user did not accept the terms of use' };
      return { signer: { keyless: false, keyId: opened.keyId, tlog: tlog } };
    }
    if (tlog === false) return { error: what + ': getting signer: keyless signing requires uploading to the transparency log; remove --tlog-upload=false' };
    if (!(await confirmTerms(ctx, flags))) return { error: what + ': getting signer: getting key from Fulcio: user declined the terms of use' };
    var id = await keylessIdentity(ctx, flags, what);
    if (id.error) return { error: id.error };
    return { signer: { keyless: true, identity: id.subject, issuer: id.issuer, tlog: true } };
  }

  var SIGN_SPEC = {
    str: ['key', 'identity-token', 'oidc-issuer', 'oidc-provider', 'oidc-client-id', 'fulcio-url', 'rekor-url', 'output-signature', 'output-certificate',
      'annotations', 'predicate', 'type', 'certificate', 'registry-username', 'registry-password', 'tlog-upload', 'upload', 'replace'],
    multi: ['annotations'],
    bool: ['yes', 'recursive', 'allow-insecure-registry', 'no-tlog-upload', 'new-bundle-format', 'use-signing-config'],
    alias: { y: 'yes', a: 'annotations', r: 'recursive' },
  };

  function parse(ctx, args, spec, cmd) {
    var o = T.parseArgs(args, spec);
    if (o.unknown.length) { ctx.err('Error: unknown flag: ' + o.unknown[0].replace(/=.*/, '')); ctx.err('main.go:69: error during command execution: unknown flag: ' + o.unknown[0].replace(/=.*/, '')); return null; }
    if (o.missing) { fail(ctx, 'flag needs an argument: ' + o.missing); return null; }
    if (o.flags['tlog-upload'] !== undefined) o.flags['tlog-upload'] = !/^(false|0)$/i.test(String(o.flags['tlog-upload']));
    if (o.flags['no-tlog-upload']) o.flags['tlog-upload'] = false;
    return o;
  }

  function annotationsOf(list) {
    var out = {};
    (list || []).forEach(function (kv) { var i = kv.indexOf('='); if (i > 0) out[kv.slice(0, i)] = kv.slice(i + 1); });
    return out;
  }

  /* ---------------- commands ---------------- */

  async function cmdGenerateKeyPair(ctx, args) {
    var o = parse(ctx, args, { str: ['output-key-prefix', 'kms'] }, 'generate-key-pair');
    if (!o) return 1;
    var prefix = o.flags['output-key-prefix'] || 'cosign';
    if (ctx.fs.exists(prefix + '.key')) {
      var ans = String(await ctx.read('File ' + prefix + '.key already exists. Overwrite (y/n)? ') || '').trim().toLowerCase();
      if (ans !== 'y' && ans !== 'yes') return fail(ctx, 'generating key pair: file ' + prefix + '.key already exists, not overwriting');
    }
    var pw1 = await password(ctx, 'Enter password for private key: ');
    if (!(ctx.env && ctx.env.COSIGN_PASSWORD !== undefined)) {
      var pw2 = String(await ctx.read('Enter password for private key again: ', { secret: true }) || '');
      if (pw1 !== pw2) return fail(ctx, 'generating key pair: passwords do not match');
    }
    var pair = makeKeyPair(T.now(ctx) + ':' + prefix + ':' + (ctx.cwd || ''), pw1);
    var e1 = T.writeFile(ctx, prefix + '.key', pair.priv);
    if (e1) return fail(ctx, 'generating key pair: open ' + prefix + '.key: ' + e1);
    T.writeFile(ctx, prefix + '.pub', pair.pub);
    ctx.err('Private key written to ' + prefix + '.key');
    ctx.err('Public key written to ' + prefix + '.pub');
    return 0;
  }

  async function cmdSign(ctx, args) {
    var o = parse(ctx, args, SIGN_SPEC, 'sign');
    if (!o) return 1;
    var ref = o.positional[0];
    if (!ref) return fail(ctx, 'requires at least 1 arg(s), only received 0');
    var img = resolveImage(ctx, ref);
    if (img.error) return fail(ctx, 'signing [' + ref + ']: accessing entity: ' + img.error);
    tagWarning(ctx, ref, img.p);
    var what = 'signing [' + ref + ']';
    var s = await signer(ctx, o.flags, what);
    if (s.error) return fail(ctx, s.error);
    if (!canWrite(ctx, img.p)) return fail(ctx, what + ': signing digest: pushing signature: ' + unauthorized(img.p, img.r.digest, 'sig'));
    var art = KS.registry.attach(img.r.digest, Object.assign({ kind: 'signature', ref: ref, repo: img.p.full, at: T.now(ctx), annotations: annotationsOf(o.flags.annotations) }, s.signer));
    if (s.signer.tlog) ctx.err('tlog entry created with index: ' + art.logIndex);
    ctx.err('Pushing signature to: ' + img.p.full.replace(/^docker\.io\//, 'index.docker.io/'));
    return 0;
  }

  async function cmdAttest(ctx, args) {
    var o = parse(ctx, args, SIGN_SPEC, 'attest');
    if (!o) return 1;
    var ref = o.positional[0];
    if (!ref) return fail(ctx, 'requires at least 1 arg(s), only received 0');
    if (!o.flags.predicate) return fail(ctx, 'required flag(s) "predicate" not set');
    var pf = T.readFile(ctx, o.flags.predicate);
    if (!pf.ok) return fail(ctx, 'open ' + o.flags.predicate + ': no such file or directory');
    var predicate;
    try { predicate = JSON.parse(pf.text); } catch (e) { return fail(ctx, 'signing ' + ref + ': invalid predicate: ' + o.flags.predicate + ' is not valid JSON'); }
    var type = o.flags.type || 'custom';
    var predicateType = PREDICATE_TYPES[type] || (/^https?:\/\//.test(type) ? type : null);
    if (!predicateType) return fail(ctx, 'invalid argument "' + type + '" for "--type" flag: invalid attestation type');
    var img = resolveImage(ctx, ref);
    if (img.error) return fail(ctx, 'signing ' + ref + ': accessing entity: ' + img.error);
    tagWarning(ctx, ref, img.p);
    var what = 'signing ' + ref;
    var s = await signer(ctx, o.flags, what);
    if (s.error) return fail(ctx, s.error);
    ctx.err('Using payload from: ' + o.flags.predicate);
    if (!canWrite(ctx, img.p)) return fail(ctx, what + ': uploading attestation: ' + unauthorized(img.p, img.r.digest, 'att'));
    var art = KS.registry.attach(img.r.digest, Object.assign({ kind: 'attestation', ref: ref, repo: img.p.full, at: T.now(ctx), predicateType: predicateType, predicate: predicate }, s.signer));
    if (s.signer.tlog) ctx.err('tlog entry created with index: ' + art.logIndex);
    return 0;
  }

  var VERIFY_SPEC = {
    str: ['key', 'certificate-identity', 'certificate-identity-regexp', 'certificate-oidc-issuer', 'certificate-oidc-issuer-regexp', 'output', 'type',
      'rekor-url', 'certificate', 'certificate-chain', 'annotations', 'policy', 'attachment', 'trusted-root', 'certificate-github-workflow-repository'],
    multi: ['annotations'],
    bool: ['insecure-ignore-tlog', 'insecure-ignore-sct', 'local-image', 'check-claims', 'offline', 'private-infrastructure', 'new-bundle-format', 'use-signed-timestamps'],
    alias: { o: 'output', a: 'annotations' },
  };

  function matcher(flags) {
    function test(exact, regex, value) {
      if (exact !== undefined) return exact === value;
      if (regex !== undefined) { try { return new RegExp(regex).test(value); } catch (e) { return false; } }
      return false;
    }
    return function (sig) {
      if (flags.key) return !sig.keyless && sig.keyId === flags.keyId;
      return sig.keyless && test(flags['certificate-identity'], flags['certificate-identity-regexp'], sig.identity) &&
        test(flags['certificate-oidc-issuer'], flags['certificate-oidc-issuer-regexp'], sig.issuer);
    };
  }

  function verifyPrecheck(ctx, o) {
    if (o.flags.key) {
      var kf = T.readFile(ctx, o.flags.key);
      if (!kf.ok) return 'loading public key: open ' + o.flags.key + ': no such file or directory';
      var keyId = /PRIVATE KEY/.test(kf.text) ? null : keyIdOf(kf.text);
      if (!keyId) return 'loading public key: PEM decoding failed';
      o.flags.keyId = keyId;
      return null;
    }
    if (o.flags['certificate-identity'] === undefined && o.flags['certificate-identity-regexp'] === undefined) {
      return '--certificate-identity or --certificate-identity-regexp is required for verification in keyless mode';
    }
    if (o.flags['certificate-oidc-issuer'] === undefined && o.flags['certificate-oidc-issuer-regexp'] === undefined) {
      return '--certificate-oidc-issuer or --certificate-oidc-issuer-regexp is required for verification in keyless mode';
    }
    return null;
  }

  function mismatchDetail(o, sigs) {
    if (o.flags.key) return 'error verifying signature: invalid signature when validating ASN.1 encoded signature';
    var keyless = sigs.filter(function (s) { return s.keyless; });
    if (!keyless.length) return 'expected keyless signatures, got signatures verified by a public key: none of the expected identities matched what was in the certificate';
    var s = keyless[keyless.length - 1];
    return 'none of the expected identities matched what was in the certificate, got subjects [' + s.identity + '] with issuer ' + s.issuer;
  }

  function header(ctx, ref, o) {
    ctx.err('');
    ctx.err('Verification for ' + ref + ' --');
    ctx.err('The following checks were performed on each of these signatures:');
    ctx.err('  - The cosign claims were validated');
    if (!o.flags['insecure-ignore-tlog']) ctx.err('  - Existence of the claims in the transparency log was verified offline');
    ctx.err(o.flags.key ? '  - The signatures were verified against the specified public key' : '  - The code-signing certificate was verified using trusted certificate authority certificates');
  }

  function bundle(sig) {
    var body = U.b64encode(JSON.stringify({ apiVersion: '0.0.1', kind: sig.kind === 'attestation' ? 'intoto' : 'hashedrekord', spec: { signature: { content: sig.digest } } }));
    return { SignedEntryTimestamp: U.b64encode('MEUCIQ' + U.hexDigest('set' + sig.logIndex, 40)), Payload: { body: body, integratedTime: Math.floor((sig.at || T.BASE_TIME) / 1000), logIndex: sig.logIndex, logID: REKOR_LOG_ID } };
  }

  async function cmdVerify(ctx, args) {
    var o = parse(ctx, args, VERIFY_SPEC, 'verify');
    if (!o) return 1;
    var ref = o.positional[0];
    if (!ref) return fail(ctx, 'requires at least 1 arg(s), only received 0');
    var pre = verifyPrecheck(ctx, o);
    if (pre) return fail(ctx, pre);
    var img = resolveImage(ctx, ref);
    if (img.error) return fail(ctx, img.error);
    await ctx.sleep(600);
    var sigs = KS.registry.artifacts(img.r.digest).filter(function (a) { return a.kind === 'signature'; });
    if (!sigs.length) return fail(ctx, 'no signatures found');
    var ok = sigs.filter(matcher(o.flags));
    var want = annotationsOf(o.flags.annotations);
    ok = ok.filter(function (s) { return Object.keys(want).every(function (k) { return (s.annotations || {})[k] === want[k]; }); });
    if (!ok.length) return fail(ctx, 'no matching signatures: ' + (Object.keys(want).length && sigs.filter(matcher(o.flags)).length ? 'missing or incorrect annotation' : mismatchDetail(o, sigs)));
    header(ctx, ref, o);
    var repo = img.p.full.replace(/^docker\.io\//, 'index.docker.io/');
    var payload = ok.map(function (s) {
      var optional = {};
      if (s.keyless) optional['1.3.6.1.4.1.57264.1.1'] = s.issuer;
      if (!o.flags['insecure-ignore-tlog']) optional.Bundle = bundle(s);
      if (s.keyless) { optional.Issuer = s.issuer; optional.Subject = s.identity; }
      Object.keys(s.annotations || {}).forEach(function (k) { optional[k] = s.annotations[k]; });
      return { critical: { identity: { 'docker-reference': repo }, image: { 'docker-manifest-digest': img.r.digest }, type: 'cosign container image signature' }, optional: optional };
    });
    if (o.flags.output === 'text') {
      ok.forEach(function (s) {
        if (s.keyless) { ctx.err('Certificate subject: ' + s.identity); ctx.err('Certificate issuer URL: ' + s.issuer); }
        ctx.out('{"critical":{"identity":{"docker-reference":"' + repo + '"},"image":{"docker-manifest-digest":"' + img.r.digest + '"},"type":"cosign container image signature"},"optional":' + JSON.stringify(payload[ok.indexOf(s)].optional) + '}');
      });
      return 0;
    }
    ctx.out('');
    ctx.out(JSON.stringify(payload));
    return 0;
  }

  async function cmdVerifyAttestation(ctx, args) {
    var o = parse(ctx, args, VERIFY_SPEC, 'verify-attestation');
    if (!o) return 1;
    var ref = o.positional[0];
    if (!ref) return fail(ctx, 'requires at least 1 arg(s), only received 0');
    var pre = verifyPrecheck(ctx, o);
    if (pre) return fail(ctx, pre);
    var img = resolveImage(ctx, ref);
    if (img.error) return fail(ctx, img.error);
    await ctx.sleep(600);
    var atts = KS.registry.artifacts(img.r.digest).filter(function (a) { return a.kind === 'attestation'; });
    if (!atts.length) return fail(ctx, 'no matching attestations: no attestations found');
    var signed = atts.filter(matcher(o.flags));
    if (!signed.length) return fail(ctx, 'no matching attestations: ' + mismatchDetail(o, atts));
    var type = o.flags.type || 'custom';
    var predicateType = PREDICATE_TYPES[type] || type;
    var typed = signed.filter(function (a) { return a.predicateType === predicateType; });
    if (!typed.length) return fail(ctx, 'none of the attestations matched the predicate type: ' + type + ', found: ' + signed.map(function (a) { return a.predicateType; }).join(','));
    header(ctx, ref, o);
    typed.forEach(function (a) {
      if (a.keyless) { ctx.err('Certificate subject: ' + a.identity); ctx.err('Certificate issuer URL: ' + a.issuer); }
      var statement = { _type: 'https://in-toto.io/Statement/v0.1', predicateType: a.predicateType,
        subject: [{ name: img.p.full.replace(/^docker\.io\//, 'index.docker.io/'), digest: { sha256: img.r.digest.slice(7) } }], predicate: a.predicate };
      ctx.out(JSON.stringify({ payloadType: 'application/vnd.in-toto+json', payload: U.b64encode(JSON.stringify(statement)),
        signatures: [{ keyid: a.keyless ? '' : a.keyId.slice(0, 16), sig: U.b64encode('MEQCI' + U.hexDigest('att-sig' + a.logIndex, 48)) }] }));
    });
    return 0;
  }

  async function cmdTree(ctx, args) {
    var o = parse(ctx, args, { str: ['platform'], bool: ['allow-insecure-registry', 'experimental-oci11'] }, 'tree');
    if (!o) return 1;
    var ref = o.positional[0];
    if (!ref) return fail(ctx, 'requires at least 1 arg(s), only received 0');
    var img = resolveImage(ctx, ref);
    if (img.error) return fail(ctx, img.error);
    var arts = KS.registry.artifacts(img.r.digest);
    var base = img.p.full.replace(/^docker\.io\//, 'index.docker.io/') + ':' + img.r.digest.replace(':', '-');
    ctx.out('📦 Supply Chain Security Related artifacts for an image: ' + ref);
    if (!arts.length) {
      ctx.out('No Supply Chain Security Related Artifacts artifacts found for image ' + ref + ',');
      ctx.out(' start creating one with simply running$ cosign sign <img>');
      return 0;
    }
    [['attestation', '💾 Attestations for an image tag: ', '.att'], ['signature', '🔐 Signatures for an image tag: ', '.sig'], ['sbom', '📦 SBOMs for an image tag: ', '.sbom']].forEach(function (g) {
      var list = arts.filter(function (a) { return a.kind === g[0]; });
      if (!list.length) return;
      ctx.out('└── ' + g[1] + base + g[2]);
      list.forEach(function (a) { ctx.out('   └── 🍒 ' + a.digest); });
    });
    return 0;
  }

  function cmdTriangulate(ctx, args) {
    var o = parse(ctx, args, { str: ['type'] }, 'triangulate');
    if (!o) return 1;
    var img = resolveImage(ctx, o.positional[0] || '');
    if (img.error) return fail(ctx, img.error);
    var suffix = { signature: 'sig', attestation: 'att', sbom: 'sbom', digest: '' }[o.flags.type || 'signature'];
    ctx.out(img.p.full.replace(/^docker\.io\//, 'index.docker.io/') + ':' + img.r.digest.replace(':', '-') + (suffix ? '.' + suffix : ''));
    return 0;
  }

  async function cmdPublicKey(ctx, args) {
    var o = parse(ctx, args, { str: ['key', 'outfile'] }, 'public-key');
    if (!o) return 1;
    if (!o.flags.key) return fail(ctx, 'required flag(s) "key" not set');
    var kf = T.readFile(ctx, o.flags.key);
    if (!kf.ok) return fail(ctx, 'reading key: open ' + o.flags.key + ': no such file or directory');
    var opened = openPrivateKey(kf.text, await password(ctx, 'Enter password for private key: '));
    if (opened.error) return fail(ctx, 'reading key: ' + opened.error);
    if (o.flags.outfile) { T.writeFile(ctx, o.flags.outfile, opened.pub); ctx.err('Public key written to ' + o.flags.outfile); return 0; }
    ctx.out(opened.pub.replace(/\n$/, ''));
    return 0;
  }

  function cmdDownload(ctx, args) {
    var what = args[0];
    var img = resolveImage(ctx, args[1] || '');
    if (img.error) return fail(ctx, img.error);
    var arts = KS.registry.artifacts(img.r.digest).filter(function (a) { return a.kind === (what === 'attestation' ? 'attestation' : 'signature'); });
    if (!arts.length) return fail(ctx, what === 'attestation' ? 'found no attestations' : 'no signatures associated with ' + img.p.full + '@' + img.r.digest);
    arts.forEach(function (a) {
      ctx.out(JSON.stringify({ Base64Signature: U.b64encode('MEUCIQ' + U.hexDigest('sig' + a.logIndex, 40)), Payload: U.b64encode(JSON.stringify({ critical: { identity: { 'docker-reference': img.p.full }, image: { 'docker-manifest-digest': img.r.digest }, type: 'cosign container image signature' }, optional: null })), Cert: a.keyless ? 'MIIC1jCCAlygAwIBAgIU' : null, Chain: null, Bundle: bundle(a), RFC3161Timestamp: null }));
    });
    return 0;
  }

  function cmdVersion(ctx, args) {
    if (args.indexOf('--json') >= 0) {
      ctx.out(JSON.stringify({ gitVersion: VERSION, gitCommit: '0e48502cf5ef34e2e60bbd3617aa19945712f705', gitTreeState: 'clean', buildDate: '2025-10-10T15:22:43Z', goVersion: 'go1.25.1', compiler: 'gc', platform: 'linux/amd64' }, null, 2));
      return 0;
    }
    [
      '  ______   ______        _______. __    _______ .__   __.',
      ' /      | /  __  \\      /       ||  |  /  _____||  \\ |  |',
      "|  ,----'|  |  |  |    |   (----`|  | |  |  __  |   \\|  |",
      '|  |     |  |  |  |     \\   \\    |  | |  | |_ | |  . `  |',
      "|  `----.|  `--'  | .----)   |   |  | |  |__| | |  |\\   |",
      ' \\______| \\______/  |_______/    |__|  \\______| |__| \\__|',
      'cosign: A tool for Container Signing, Verification and Storage in an OCI registry.',
      '',
      'GitVersion:    ' + VERSION,
      'GitCommit:     0e48502cf5ef34e2e60bbd3617aa19945712f705',
      'GitTreeState:  clean',
      'BuildDate:     2026-11-24T16:08:51Z',
      'GoVersion:     go1.27.0',
      'Compiler:      gc',
      'Platform:      linux/amd64',
      '',
    ].forEach(function (l) { ctx.out(l); });
    return 0;
  }

  var HELP = [
    'A tool for Container Signing, Verification and Storage in an OCI registry.', '',
    'Usage:', '  cosign [command]', '',
    'Available Commands:',
    '  attest                      Attest the supplied container image.',
    '  download                    Provides utilities for downloading artifacts and attached artifacts in a registry',
    '  generate-key-pair           Generates a key-pair.',
    '  help                        Help about any command',
    '  public-key                  Gets a public key from the key-pair.',
    '  sign                        Sign the supplied container image.',
    '  tree                        Display supply chain security related artifacts for an image such as signatures, SBOMs and attestations',
    '  triangulate                 Outputs the located cosign image reference. This is the location where cosign stores the specified artifact type.',
    '  verify                      Verify a signature on the supplied container image',
    '  verify-attestation          Verify an attestation on the supplied container image',
    '  version                     Prints the version', '',
    'Flags:', '  -h, --help                   help for cosign', '      --output-file string     log output to a file', '  -t, --timeout duration       timeout for commands (default 3m0s)', '  -d, --verbose                log debug output', '',
    'Use "cosign [command] --help" for more information about a command.',
  ];

  var SUBS = {
    'generate-key-pair': cmdGenerateKeyPair, sign: cmdSign, verify: cmdVerify, attest: cmdAttest, 'verify-attestation': cmdVerifyAttestation,
    tree: cmdTree, triangulate: cmdTriangulate, 'public-key': cmdPublicKey, download: cmdDownload, version: cmdVersion,
  };

  async function cosign(ctx) {
    var args = ctx.args.slice();
    if (!args.length || args[0] === '--help' || args[0] === '-h' || args[0] === 'help') { HELP.forEach(function (l) { ctx.out(l); }); return 0; }
    var sub = args.shift();
    var fn = SUBS[sub];
    if (!fn) return fail(ctx, 'unknown command "' + sub + '" for "cosign"');
    if (args.indexOf('--help') >= 0 || args.indexOf('-h') >= 0) { ctx.out('Usage:\n  cosign ' + sub + ' [flags]'); return 0; }
    return fn(ctx, args);
  }

  KS.commands.register('cosign', cosign, {
    summary: 'Sigstore cosign: sign, verify, attest and inspect container images',
    complete: function (ctx, words) { return words.length <= 2 ? Object.keys(SUBS).sort() : []; },
  });

  KS.cosign = { keyIdOf: keyIdOf, openPrivateKey: openPrivateKey, PREDICATE_TYPES: PREDICATE_TYPES, DEFAULT_IDENTITY: DEFAULT_IDENTITY };
})();

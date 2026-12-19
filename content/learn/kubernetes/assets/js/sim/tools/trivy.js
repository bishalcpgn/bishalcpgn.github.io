/* tools/trivy.js: owner tools (security). trivy image/config/fs/k8s/sbom/version with a curated
 * vulnerability DB, real KSV/DS misconfiguration checks on manifests in the virtual FS, secret
 * scanning, and the aqua/trivy-operator Helm chart (VulnerabilityReport, ConfigAuditReport). */
(function () {
  'use strict';

  var KS = globalThis.KubeSim = globalThis.KubeSim || {};
  var U = KS.util;
  var T = KS.sectools;
  var VERSION = KS.versions.trivy;
  var DOCS = 'https://trivy.dev/docs/v' + VERSION.replace(/\.\d+$/, ''); // pkg/version/doc/doc.go: https://trivy.dev/docs/v<major.minor>/<path>#<fragment>
  var ALPINE_NOW = '3.24.4'; // Alpine of the newest images in the catalog (supported until 2028-06-01)
  var SEVS = ['UNKNOWN', 'LOW', 'MEDIUM', 'HIGH', 'CRITICAL'];

  /* =====================================================================
   * Curated vulnerability DB. Rows: [pkg, installed, id, severity, status, fixed, title]
   * ===================================================================== */

  function rows(text) {
    return text.trim().split('\n').map(function (l) {
      var c = l.split('|').map(function (x) { return x.trim(); });
      return { pkg: c[0], installed: c[1], id: c[2], severity: c[3], status: c[4], fixed: c[5] || '', title: c[6] };
    });
  }

  var DEB11 = rows([
    'apt|2.2.4|CVE-2011-3374|LOW|affected||It was found that apt-key in apt, all versions, do not correctly validate gpg keys with the master keyring, leading to a potential man-in-the-middle attack.',
    'bash|5.1-2+deb11u1|TEMP-0841856-B18BAF|LOW|affected||[Privilege escalation possible to other user than root]',
    'coreutils|8.32-4+b1|CVE-2016-2781|LOW|will_not_fix||coreutils: Non-privileged session can escape to the parent session in chroot',
    'coreutils|8.32-4+b1|CVE-2017-18018|LOW|affected||coreutils: race condition vulnerability in chown and chgrp',
    'curl|7.74.0-1.3+deb11u1|CVE-2023-38545|HIGH|fixed|7.74.0-1.3+deb11u10|curl: heap based buffer overflow in the SOCKS5 proxy handshake',
    'curl|7.74.0-1.3+deb11u1|CVE-2022-27782|MEDIUM|fixed|7.74.0-1.3+deb11u2|curl: fooled by a TLS/SSH config reuse',
    'curl|7.74.0-1.3+deb11u1|CVE-2023-27535|MEDIUM|fixed|7.74.0-1.3+deb11u8|curl: FTP too eager connection reuse',
    'libc-bin|2.31-13+deb11u3|CVE-2023-4806|MEDIUM|affected||glibc: potential use-after-free in getaddrinfo()',
    'libc-bin|2.31-13+deb11u3|CVE-2010-4756|LOW|affected||glibc: glob implementation can cause excessive CPU and memory consumption due to crafted glob expressions',
    'libc6|2.31-13+deb11u3|CVE-2023-4806|MEDIUM|affected||glibc: potential use-after-free in getaddrinfo()',
    'libc6|2.31-13+deb11u3|CVE-2010-4756|LOW|affected||glibc: glob implementation can cause excessive CPU and memory consumption due to crafted glob expressions',
    'libcurl4|7.74.0-1.3+deb11u1|CVE-2022-32221|CRITICAL|fixed|7.74.0-1.3+deb11u5|curl: POST following PUT confusion',
    'libcurl4|7.74.0-1.3+deb11u1|CVE-2023-38545|HIGH|fixed|7.74.0-1.3+deb11u10|curl: heap based buffer overflow in the SOCKS5 proxy handshake',
    'libcurl4|7.74.0-1.3+deb11u1|CVE-2022-27782|MEDIUM|fixed|7.74.0-1.3+deb11u2|curl: fooled by a TLS/SSH config reuse',
    'libcurl4|7.74.0-1.3+deb11u1|CVE-2023-27535|MEDIUM|fixed|7.74.0-1.3+deb11u8|curl: FTP too eager connection reuse',
    'libexpat1|2.2.10-2+deb11u3|CVE-2022-40674|CRITICAL|fixed|2.2.10-2+deb11u4|expat: a use-after-free in the doContent function in xmlparse.c',
    'libgnutls30|3.7.1-5|CVE-2022-2509|HIGH|fixed|3.7.1-5+deb11u2|gnutls: Double free during gnutls_pkcs7_verify',
    'libgnutls30|3.7.1-5|CVE-2023-0361|MEDIUM|fixed|3.7.1-5+deb11u3|gnutls: timing side-channel in the TLS RSA key exchange code',
    'libpcre2-8-0|10.36-2|CVE-2022-1586|MEDIUM|fixed|10.36-2+deb11u1|pcre2: Out-of-bounds read in compile_xclass_matchingpath in pcre2_jit_compile.c',
    'libpcre2-8-0|10.36-2|CVE-2022-1587|MEDIUM|fixed|10.36-2+deb11u1|pcre2: Out-of-bounds read in get_recurse_data_length in pcre2_jit_compile.c',
    'libssl1.1|1.1.1n-0+deb11u1|CVE-2022-2068|HIGH|fixed|1.1.1n-0+deb11u3|openssl: the c_rehash script allows command injection',
    'libssl1.1|1.1.1n-0+deb11u1|CVE-2023-0286|HIGH|fixed|1.1.1n-0+deb11u4|openssl: X.400 address type confusion in X.509 GeneralName',
    'libssl1.1|1.1.1n-0+deb11u1|CVE-2023-0215|MEDIUM|fixed|1.1.1n-0+deb11u4|openssl: use-after-free following BIO_new_NDEF',
    'libssl1.1|1.1.1n-0+deb11u1|CVE-2024-0727|MEDIUM|fixed|1.1.1w-0+deb11u2|openssl: denial of service via null dereference',
    'libsystemd0|247.3-7|CVE-2023-26604|HIGH|affected||systemd: privilege escalation via the less pager',
    'libsystemd0|247.3-7|CVE-2023-7008|MEDIUM|affected||systemd-resolved: Unsigned name response in signed zone is not refused when DNSSEC=yes',
    'libtiff5|4.2.0-1+deb11u1|CVE-2022-3970|HIGH|fixed|4.2.0-1+deb11u3|libtiff: integer overflow in tiffcrop.c',
    'libtiff5|4.2.0-1+deb11u1|CVE-2023-25433|MEDIUM|affected||libtiff: Buffer Overflow via /libtiff/tools/tiffcrop.c',
    'libtiff5|4.2.0-1+deb11u1|CVE-2023-26965|MEDIUM|affected||libtiff: heap-based use after free via a crafted TIFF image in loadImage()',
    'libudev1|247.3-7|CVE-2023-7008|MEDIUM|affected||systemd-resolved: Unsigned name response in signed zone is not refused when DNSSEC=yes',
    'libxml2|2.9.10+dfsg-6.7+deb11u2|CVE-2022-40303|HIGH|fixed|2.9.10+dfsg-6.7+deb11u3|libxml2: integer overflows with XML_PARSE_HUGE',
    'libxml2|2.9.10+dfsg-6.7+deb11u2|CVE-2022-40304|HIGH|fixed|2.9.10+dfsg-6.7+deb11u3|libxml2: dict corruption caused by entity reference cycles',
    'libxml2|2.9.10+dfsg-6.7+deb11u2|CVE-2023-39615|MEDIUM|affected||libxml2: crafted xml can cause global buffer overflow',
    'login|1:4.8.1-1|CVE-2007-5686|LOW|affected||initscripts in rPath Linux 1 sets insecure permissions for the /var/log/btmp file, which allows local users to obtain sensitive information',
    'openssl|1.1.1n-0+deb11u1|CVE-2022-2068|HIGH|fixed|1.1.1n-0+deb11u3|openssl: the c_rehash script allows command injection',
    'openssl|1.1.1n-0+deb11u1|CVE-2023-0286|HIGH|fixed|1.1.1n-0+deb11u4|openssl: X.400 address type confusion in X.509 GeneralName',
    'openssl|1.1.1n-0+deb11u1|CVE-2023-0215|MEDIUM|fixed|1.1.1n-0+deb11u4|openssl: use-after-free following BIO_new_NDEF',
    'openssl|1.1.1n-0+deb11u1|CVE-2024-0727|MEDIUM|fixed|1.1.1w-0+deb11u2|openssl: denial of service via null dereference',
    'passwd|1:4.8.1-1|CVE-2007-5686|LOW|affected||initscripts in rPath Linux 1 sets insecure permissions for the /var/log/btmp file, which allows local users to obtain sensitive information',
    'perl-base|5.32.1-4+deb11u2|CVE-2011-4116|LOW|affected||perl: File:: Temp insecure temporary file handling',
    'tar|1.34+dfsg-1|CVE-2005-2541|LOW|affected||tar: does not properly warn the user when extracting setuid or setgid files',
    'zlib1g|1:1.2.11.dfsg-2+deb11u1|CVE-2022-37434|CRITICAL|fixed|1:1.2.11.dfsg-2+deb11u2|zlib: heap-based buffer over-read and overflow in inflate() in inflate.c via a large gzip header extra field',
  ].join('\n'));

  var DEB12 = rows([
    'apt|2.6.1|CVE-2011-3374|LOW|affected||It was found that apt-key in apt, all versions, do not correctly validate gpg keys with the master keyring, leading to a potential man-in-the-middle attack.',
    'bash|5.2.15-2+b8|TEMP-0841856-B18BAF|LOW|affected||[Privilege escalation possible to other user than root]',
    'coreutils|9.1-1|CVE-2016-2781|LOW|will_not_fix||coreutils: Non-privileged session can escape to the parent session in chroot',
    'coreutils|9.1-1|CVE-2017-18018|LOW|affected||coreutils: race condition vulnerability in chown and chgrp',
    'curl|7.88.1-10+deb12u12|CVE-2024-2379|LOW|affected||curl: QUIC certificate check bypass with wolfSSL',
    'libc-bin|2.36-9+deb12u10|CVE-2025-4802|HIGH|fixed|2.36-9+deb12u11|glibc: static setuid binary dlopen may incorrectly search LD_LIBRARY_PATH',
    'libc-bin|2.36-9+deb12u10|CVE-2010-4756|LOW|affected||glibc: glob implementation can cause excessive CPU and memory consumption due to crafted glob expressions',
    'libc-bin|2.36-9+deb12u10|CVE-2019-1010022|LOW|affected||glibc: stack guard protection bypass',
    'libc6|2.36-9+deb12u10|CVE-2025-4802|HIGH|fixed|2.36-9+deb12u11|glibc: static setuid binary dlopen may incorrectly search LD_LIBRARY_PATH',
    'libc6|2.36-9+deb12u10|CVE-2010-4756|LOW|affected||glibc: glob implementation can cause excessive CPU and memory consumption due to crafted glob expressions',
    'libc6|2.36-9+deb12u10|CVE-2019-1010022|LOW|affected||glibc: stack guard protection bypass',
    'libcurl4|7.88.1-10+deb12u12|CVE-2024-2379|LOW|affected||curl: QUIC certificate check bypass with wolfSSL',
    'libgnutls30|3.7.9-2+deb12u4|CVE-2025-32988|MEDIUM|fixed|3.7.9-2+deb12u5|gnutls: Vulnerability in GnuTLS otherName SAN export',
    'libsystemd0|252.38-1~deb12u1|CVE-2023-31437|LOW|affected||An issue was discovered in systemd 253. An attacker can modify a sealed log file such that, in some views, not all existing and sealed log messages are displayed.',
    'libsystemd0|252.38-1~deb12u1|CVE-2013-4392|LOW|affected||systemd: TOCTOU race condition when updating file permissions and SELinux security contexts',
    'libtiff6|4.5.0-6+deb12u2|CVE-2023-52355|HIGH|affected||libtiff: TIFFRasterScanlineSize64 produce too-big size and could cause OOM',
    'libtiff6|4.5.0-6+deb12u2|CVE-2023-6277|MEDIUM|affected||libtiff: Out-of-memory in TIFFOpen via a craft file',
    'libudev1|252.38-1~deb12u1|CVE-2013-4392|LOW|affected||systemd: TOCTOU race condition when updating file permissions and SELinux security contexts',
    'login|1:4.13+dfsg1-1+b1|CVE-2007-5686|LOW|affected||initscripts in rPath Linux 1 sets insecure permissions for the /var/log/btmp file, which allows local users to obtain sensitive information',
    'perl-base|5.36.0-7+deb12u2|CVE-2023-31484|HIGH|affected||perl: CPAN.pm does not verify TLS certificates when downloading distributions over HTTPS',
    'perl-base|5.36.0-7+deb12u2|CVE-2011-4116|LOW|affected||perl: File:: Temp insecure temporary file handling',
    'tar|1.34+dfsg-1.2+deb12u1|CVE-2005-2541|LOW|affected||tar: does not properly warn the user when extracting setuid or setgid files',
    'zlib1g|1:1.2.13.dfsg-1|CVE-2023-45853|CRITICAL|will_not_fix||zlib: integer overflow and resultant heap-based buffer overflow in zipOpenNewFileInZip4_6',
  ].join('\n'));

  var DEB12_OLD = rows([
    'libexpat1|2.5.0-1|CVE-2024-45491|CRITICAL|fixed|2.5.0-1+deb12u1|libexpat: Integer Overflow or Wraparound',
    'libexpat1|2.5.0-1|CVE-2024-45492|CRITICAL|fixed|2.5.0-1+deb12u1|libexpat: integer overflow',
    'libssl3|3.0.11-1~deb12u2|CVE-2024-5535|LOW|fixed|3.0.15-1~deb12u1|openssl: SSL_select_next_proto buffer overread',
    'libssl3|3.0.11-1~deb12u2|CVE-2024-6119|HIGH|fixed|3.0.14-1~deb12u2|openssl: Possible denial of service in X.509 name checks',
    'libgnutls30|3.7.9-2+deb12u2|CVE-2024-28834|MEDIUM|fixed|3.7.9-2+deb12u3|gnutls: vulnerable to Minerva side-channel information leak',
    'libxml2|2.9.14+dfsg-1.3~deb12u1|CVE-2024-25062|HIGH|fixed|2.9.14+dfsg-1.3~deb12u2|libxml2: use-after-free in XMLReader',
  ].join('\n'));

  var DEB13 = rows([
    'apt|3.0.3|CVE-2011-3374|LOW|affected||It was found that apt-key in apt, all versions, do not correctly validate gpg keys with the master keyring, leading to a potential man-in-the-middle attack.',
    'bash|5.2.37-2+b5|TEMP-0841856-B18BAF|LOW|affected||[Privilege escalation possible to other user than root]',
    'coreutils|9.7-3|CVE-2017-18018|LOW|affected||coreutils: race condition vulnerability in chown and chgrp',
    'libc-bin|2.41-12|CVE-2010-4756|LOW|affected||glibc: glob implementation can cause excessive CPU and memory consumption due to crafted glob expressions',
    'libc6|2.41-12|CVE-2010-4756|LOW|affected||glibc: glob implementation can cause excessive CPU and memory consumption due to crafted glob expressions',
    'login.defs|1:4.17.4-2|CVE-2007-5686|LOW|affected||initscripts in rPath Linux 1 sets insecure permissions for the /var/log/btmp file, which allows local users to obtain sensitive information',
    'perl-base|5.40.1-6|CVE-2011-4116|LOW|affected||perl: File:: Temp insecure temporary file handling',
    'sqv|1.3.0-3|CVE-2025-46711|MEDIUM|affected||sqv: Reading of uninitialized memory when verifying a cleartext signature',
    'tar|1.35+dfsg-3.1|CVE-2005-2541|LOW|affected||tar: does not properly warn the user when extracting setuid or setgid files',
  ].join('\n'));

  var ALPINE321 = rows([
    'busybox|1.37.0-r12|CVE-2025-46394|LOW|fixed|1.37.0-r13|busybox: tar hides malicious file names',
    'busybox-binsh|1.37.0-r12|CVE-2025-46394|LOW|fixed|1.37.0-r13|busybox: tar hides malicious file names',
    'libexpat|2.7.0-r0|CVE-2025-59375|MEDIUM|fixed|2.7.2-r0|expat: libexpat in Expat allows attackers to trigger large dynamic memory allocations via a small document',
    'ssl_client|1.37.0-r12|CVE-2025-46394|LOW|fixed|1.37.0-r13|busybox: tar hides malicious file names',
  ].join('\n'));

  var ALPINE320 = rows([
    'busybox|1.36.1-r29|CVE-2024-58251|LOW|fixed|1.36.1-r31|busybox: netstat local privilege escalation',
    'ssl_client|1.36.1-r29|CVE-2024-58251|LOW|fixed|1.36.1-r31|busybox: netstat local privilege escalation',
  ].join('\n'));

  var DEB9 = rows([
    'libc6|2.24-11+deb9u4|CVE-2021-33574|CRITICAL|will_not_fix||glibc: mq_notify does not handle separately allocated thread attributes',
    'libssl1.0.2|1.0.2u-1~deb9u1|CVE-2021-3712|HIGH|will_not_fix||openssl: Read buffer overruns processing ASN.1 strings',
    'libsqlite3-0|3.16.2-5+deb9u1|CVE-2019-8457|CRITICAL|will_not_fix||sqlite: heap out-of-bound read in function rtreenode()',
    'curl|7.52.1-5+deb9u10|CVE-2021-22945|CRITICAL|will_not_fix||curl: use-after-free and double-free in MQTT sending',
    'apache2|2.4.25-3+deb9u9|CVE-2021-44790|CRITICAL|will_not_fix||httpd: mod_lua: Possible buffer overflow when parsing multipart content',
    'apache2|2.4.25-3+deb9u9|CVE-2021-40438|CRITICAL|will_not_fix||httpd: mod_proxy: SSRF via a crafted request uri-path containing "unix:"',
    'bash|4.4-5|CVE-2019-18276|HIGH|will_not_fix||bash: when effective UID is not equal to its real UID the saved UID is not dropped',
  ].join('\n'));

  var UBUNTU = rows([
    'coreutils|9.4-3ubuntu6.1|CVE-2016-2781|LOW|affected||coreutils: Non-privileged session can escape to the parent session in chroot',
    'gpgv|2.4.4-2ubuntu17.3|CVE-2022-3219|LOW|affected||gnupg: denial of service issue (resource consumption) using compressed packets',
    'libc-bin|2.39-0ubuntu8.6|CVE-2016-20013|LOW|affected||sha256crypt and sha512crypt through 0.6 allow attackers to cause a denial of service (CPU consumption)',
    'libc6|2.39-0ubuntu8.6|CVE-2016-20013|LOW|affected||sha256crypt and sha512crypt through 0.6 allow attackers to cause a denial of service (CPU consumption)',
    'libpam-modules|1.5.3-5ubuntu5.5|CVE-2025-8941|MEDIUM|affected||linux-pam: Incomplete fix for CVE-2025-6020',
    'libpam0g|1.5.3-5ubuntu5.5|CVE-2025-8941|MEDIUM|affected||linux-pam: Incomplete fix for CVE-2025-6020',
  ].join('\n'));

  var GOSU = rows([
    'stdlib|v1.18.2|CVE-2023-24538|CRITICAL|fixed|1.19.8, 1.20.3|golang: html/template: backticks not treated as string delimiters',
    'stdlib|v1.18.2|CVE-2023-24540|CRITICAL|fixed|1.19.9, 1.20.4|golang: html/template: improper handling of JavaScript whitespace',
    'stdlib|v1.18.2|CVE-2024-24790|CRITICAL|fixed|1.21.11, 1.22.4|golang: net/netip: Unexpected behavior from Is methods for IPv4-mapped IPv6 addresses',
    'stdlib|v1.18.2|CVE-2023-39325|HIGH|fixed|1.20.10, 1.21.3|golang: net/http, x/net/http2: rapid stream resets can cause excessive work (CVE-2023-44487)',
    'stdlib|v1.18.2|CVE-2025-22871|MEDIUM|fixed|1.23.8, 1.24.2|golang: net/http: Request smuggling due to acceptance of invalid chunked data',
  ].join('\n'));

  var PIP_OLD = rows('pip|25.0.1|CVE-2025-8869|MEDIUM|fixed|25.3|pip: pip missing checks on symbolic link extraction');
  var PIP_NEW = rows('pip|25.2|CVE-2025-8869|MEDIUM|fixed|25.3|pip: pip missing checks on symbolic link extraction');

  // Library DB for lock files and `pip install name==version` in Dockerfiles: [name, below, id, sev, fixed, title]
  var LIBS = {
    pip: [
      ['flask', '2.2.5', 'CVE-2023-30861', 'HIGH', '2.3.2, 2.2.5', 'flask: Possible disclosure of permanent session cookie due to missing Vary: Cookie header'],
      ['werkzeug', '2.2.3', 'CVE-2023-25577', 'HIGH', '2.2.3', 'python-werkzeug: high resource usage when parsing multipart form data with many fields'],
      ['werkzeug', '3.0.3', 'CVE-2024-34069', 'HIGH', '3.0.3', "python-werkzeug: user may execute code on a developer's machine"],
      ['requests', '2.31.0', 'CVE-2023-32681', 'MEDIUM', '2.31.0', 'python-requests: Unintended leak of Proxy-Authorization header'],
      ['requests', '2.32.0', 'CVE-2024-35195', 'MEDIUM', '2.32.0', 'requests: subsequent requests to the same host ignore cert verification'],
      ['urllib3', '1.26.17', 'CVE-2023-43804', 'MEDIUM', '1.26.17, 2.0.6', "python-urllib3: Cookie request header isn't stripped during cross-origin redirects"],
      ['urllib3', '2.5.0', 'CVE-2025-50181', 'MEDIUM', '2.5.0', 'urllib3: urllib3 redirects are not disabled when retries are disabled on PoolManager instantiation'],
      ['pyyaml', '5.4', 'CVE-2020-14343', 'CRITICAL', '5.4', 'PyYAML: incomplete fix for CVE-2020-1747'],
      ['jinja2', '3.1.3', 'CVE-2024-22195', 'MEDIUM', '3.1.3', 'jinja2: HTML attribute injection when passing user input as keys to xmlattr filter'],
      ['jinja2', '3.1.6', 'CVE-2025-27516', 'MEDIUM', '3.1.6', 'jinja2: Jinja sandbox breakout through attr filter selecting format method'],
      ['django', '3.2.19', 'CVE-2023-31047', 'CRITICAL', '3.2.19, 4.1.9, 4.2.1', 'Django: Potential bypass of validation when uploading multiple files using one form field'],
      ['cryptography', '42.0.4', 'CVE-2024-26130', 'HIGH', '42.0.4', 'cryptography: NULL pointer dereference with pkcs12.serialize_key_and_certificates'],
      ['pillow', '10.2.0', 'CVE-2023-50447', 'HIGH', '10.2.0', 'pillow: Arbitrary Code Execution via the environment parameter'],
    ],
    npm: [
      ['lodash', '4.17.21', 'CVE-2021-23337', 'HIGH', '4.17.21', 'nodejs-lodash: command injection via template'],
      ['lodash', '4.17.19', 'CVE-2020-8203', 'HIGH', '4.17.19', 'nodejs-lodash: prototype pollution in zipObjectDeep function'],
      ['minimist', '1.2.6', 'CVE-2021-44906', 'CRITICAL', '1.2.6, 0.2.4', 'minimist: prototype pollution'],
      ['express', '4.20.0', 'CVE-2024-43796', 'LOW', '4.20.0, 5.0.0', 'express: Improper Input Handling in Express Redirects'],
      ['axios', '1.8.2', 'CVE-2025-27152', 'HIGH', '1.8.2, 0.30.0', 'axios: Possible SSRF and Credential Leakage via Absolute URL in axios Requests'],
    ],
  };

  /* Package inventories (name@version), used for pkg_num, --list-all-pkgs and SBOMs. */
  var PKGS = {
    alpineNow: 'alpine-baselayout@3.7.0-r0 alpine-baselayout-data@3.7.0-r0 alpine-keys@2.5-r0 alpine-release@3.22.2-r0 apk-tools@2.14.9-r3 brotli-libs@1.1.0-r2 busybox@1.37.0-r19 busybox-binsh@1.37.0-r19 c-ares@1.34.5-r0 ca-certificates-bundle@20250911-r0 curl@8.14.1-r2 gettext-envsubst@0.24.1-r0 libcrypto3@3.5.4-r0 libcurl@8.14.1-r2 libexpat@2.7.3-r0 libgcc@14.2.0-r6 libidn2@2.3.7-r0 libintl@0.24.1-r0 libpsl@0.21.5-r3 libssl3@3.5.4-r0 libstdc++@14.2.0-r6 libunistring@1.3-r0 libxml2@2.13.8-r0 libxslt@1.1.43-r3 musl@1.2.5-r10 musl-utils@1.2.5-r10 nghttp2-libs@1.65.0-r0 pcre2@10.46-r0 scanelf@1.3.8-r1 ssl_client@1.37.0-r19 tzdata@2025b-r0 xz-libs@5.8.1-r0 zlib@1.3.1-r2 zstd-libs@1.5.7-r0',
    nginxAlpine: 'nginx@1.29.3-r1 nginx-module-geoip@1.29.3-r1 nginx-module-image-filter@1.29.3-r1 nginx-module-njs@1.29.3.0.9.4-r1 nginx-module-xslt@1.29.3-r1 libgd@2.3.3-r10 libpng@1.6.47-r0 libjpeg-turbo@3.1.0-r0 libwebp@1.5.0-r0 libsharpyuv@1.5.0-r0 freetype@2.13.3-r0 fontconfig@2.15.0-r3 libbz2@1.0.8-r6 libavif@1.3.0-r0 aom-libs@3.12.1-r0 libdav1d@1.5.1-r0 libxpm@3.5.17-r0 libx11@1.8.11-r0 libxcb@1.17.0-r0 libxau@1.0.12-r0 libxdmcp@1.1.5-r1 libbsd@0.12.2-r0 libmd@1.1.0-r0 tiff@4.7.0-r0 libmaxminddb-libs@1.12.2-r0 libedit@20250104.3.1-r1 ncurses-terminfo-base@6.5_p20250503-r0 libncursesw@6.5_p20250503-r0',
    alpine321: 'alpine-baselayout@3.6.8-r1 alpine-baselayout-data@3.6.8-r1 alpine-keys@2.5-r0 alpine-release@3.21.3-r0 apk-tools@2.14.6-r3 busybox@1.37.0-r12 busybox-binsh@1.37.0-r12 ca-certificates-bundle@20241121-r1 libcrypto3@3.3.3-r0 libexpat@2.7.0-r0 libssl3@3.3.3-r0 musl@1.2.5-r9 musl-utils@1.2.5-r9 scanelf@1.3.8-r1 ssl_client@1.37.0-r12 zlib@1.3.1-r2 curl@8.12.1-r1 libcurl@8.12.1-r1 nginx@1.27.5-r1 pcre2@10.43-r0 tzdata@2025b-r0',
    alpine320: 'alpine-baselayout@3.6.5-r0 alpine-baselayout-data@3.6.5-r0 alpine-keys@2.4-r1 apk-tools@2.14.4-r1 busybox@1.36.1-r29 busybox-binsh@1.36.1-r29 ca-certificates-bundle@20241121-r1 libcrypto3@3.3.3-r0 libssl3@3.3.3-r0 musl@1.2.5-r1 musl-utils@1.2.5-r1 scanelf@1.3.7-r2 ssl_client@1.36.1-r29 zlib@1.3.1-r1',
    debianBase: 'adduser@3.134 base-files@12.4+deb12u12 base-passwd@3.6.1 bsdutils@1:2.38.1-5+deb12u3 ca-certificates@20230311+deb12u1 dash@0.5.12-2 debconf@1.5.82 debian-archive-keyring@2023.3+deb12u2 debianutils@5.7-0.5~deb12u1 diffutils@1:3.8-4 dpkg@1.21.22 e2fsprogs@1.47.0-2 findutils@4.9.0-4 gcc-12-base@12.2.0-14+deb12u1 gpgv@2.2.40-1.1 grep@3.8-5 gzip@1.12-1 hostname@3.23+nmu1 init-system-helpers@1.65.2 libacl1@2.3.1-3 libattr1@1:2.5.1-4 libaudit1@1:3.0.9-1 libblkid1@2.38.1-5+deb12u3 libbz2-1.0@1.0.8-5+b1 libcap-ng0@0.8.3-1+b3 libcap2@1:2.66-4+deb12u2 libcrypt1@1:4.4.33-2 libdb5.3@5.3.28+dfsg2-1 libffi8@3.4.4-1 libgcc-s1@12.2.0-14+deb12u1 libgmp10@2:6.2.1+dfsg1-1.1 libhogweed6@3.8.1-2 libidn2-0@2.3.3-1+b1 liblz4-1@1.9.4-1 liblzma5@5.4.1-1 libmd0@1.0.4-2 libmount1@2.38.1-5+deb12u3 libnettle8@3.8.1-2 libp11-kit0@0.24.1-2 libpam-modules@1.5.2-6+deb12u1 libpam-runtime@1.5.2-6+deb12u1 libpam0g@1.5.2-6+deb12u1 libpcre2-8-0@10.42-1 libselinux1@3.4-1+b6 libsemanage2@3.4-1+b5 libsepol2@3.4-2.1 libsmartcols1@2.38.1-5+deb12u3 libstdc++6@12.2.0-14+deb12u1 libtasn1-6@4.19.0-2+deb12u1 libtinfo6@6.4-4 libunistring2@1.0-2 libuuid1@2.38.1-5+deb12u3 libxxhash0@0.8.1-1 libzstd1@1.5.4-2 mawk@1.3.4.20200120-3.1 mount@2.38.1-5+deb12u3 ncurses-base@6.4-4 ncurses-bin@6.4-4 passwd@1:4.13+dfsg1-1+b1 sed@4.9-1 sysvinit-utils@3.06-4 tzdata@2025b-0+deb12u2 usr-is-merged@37~deb12u1 util-linux@2.38.1-5+deb12u3',
    nginxDebian: 'nginx@1.29.3-1~trixie nginx-module-geoip@1.29.3-1~trixie nginx-module-image-filter@1.29.3-1~trixie nginx-module-njs@1.29.3+0.9.4-1~trixie nginx-module-xslt@1.29.3-1~trixie libgd3@2.3.3-12 libpng16-16t64@1.6.48-1 libjpeg62-turbo@1:2.1.5-4 libwebp7@1.5.0-0.1 libfreetype6@2.13.3+dfsg-1 libfontconfig1@2.15.0-2.3 libxml2@2.12.7+dfsg+really2.9.14-2.1 libxslt1.1@1.1.35-1.2 libgeoip1t64@1.6.12-11 libexpat1@2.7.1-2 libssl3t64@3.5.1-1 openssl@3.5.1-1 curl@8.14.1-2 libcurl4t64@8.14.1-2 libnghttp2-14@1.64.0-1.1 libbrotli1@1.1.0-2+b7 libgnutls30t64@3.8.9-3 libsqlite3-0@3.46.1-7 libsystemd0@257.8-1~deb13u2 libudev1@257.8-1~deb13u2 zlib1g@1:1.3.dfsg+really1.3.1-1+b1',
  };

  function pkgList(text) { return text.split(/\s+/).filter(Boolean).map(function (s) { var i = s.lastIndexOf('@'); return { name: s.slice(0, i), version: s.slice(i + 1) }; }); }

  function profileFor(repo, tag, info) {
    var v = (info && info.version) || tag, variant = (info && info.variant) || '';
    var alpine = /alpine/.test(tag) || variant === 'alpine';
    var base, ios = info && info.os, aver = null;
    var alpineBase = function (ver) { var mn = parseInt(String(ver).split('.')[1], 10); return mn <= 20 ? 'alpine320' : mn === 21 ? 'alpine321' : 'alpineNow'; };
    var nginxMinor = /nginx/.test(repo) ? parseInt(String(v).split('.')[1], 10) : 0;
    if (repo === 'busybox' || repo === 'hashicorp/http-echo' || repo === 'gcr.io/google-samples/hello-app') base = { none: true };
    else if (repo === 'alpine') { aver = ios && ios.family === 'alpine' ? ios.version : v; base = alpineBase(aver); }
    else if (/nginx/.test(repo) && alpine) { aver = ios && ios.family === 'alpine' ? ios.version : (nginxMinor <= 27 ? '3.21.3' : ALPINE_NOW); base = alpineBase(aver); }
    else if (/nginx/.test(repo)) base = nginxMinor <= 21 ? 'deb11' : nginxMinor <= 25 ? 'deb12old' : (ios && ios.family === 'debian' ? (ios.codename === 'trixie' ? 'deb13' : 'deb12') : (nginxMinor <= 27 ? 'deb12' : 'deb13'));
    else if (repo === 'ubuntu') base = 'ubuntu';
    else if (repo === 'registry.k8s.io/hpa-example') base = 'deb9';
    else if (alpine || /curlimages|netshoot|podinfo/.test(repo)) { aver = ios && ios.family === 'alpine' ? ios.version : ALPINE_NOW; base = alpineBase(aver); }
    else if (/^python$/.test(repo)) base = /^3\.12/.test(v) ? 'deb12' : 'deb13';
    else if (/^(redis|postgres)$/.test(repo)) base = /^(16|7)/.test(v) ? 'deb12' : 'deb13';
    else if (repo === 'mysql') base = 'oracle';
    else if (/^registry\.k8s\.io\/|kyverno|falcosecurity|aquasec|gcr\.io\/k8s-minikube/.test(repo)) base = 'distroless';
    else base = 'deb13';
    var prof = { key: base, os: null, eosl: false, osVulns: [], osPkgs: [], lang: [] };
    var OS = {
      deb11: { family: 'debian', name: '11.3', eosl: true, vulns: DEB11, pkgs: PKGS.debianBase + ' ' + PKGS.nginxDebian },
      deb12old: { family: 'debian', name: '12.5', vulns: DEB12.concat(DEB12_OLD), pkgs: PKGS.debianBase + ' ' + PKGS.nginxDebian },
      deb12: { family: 'debian', name: (ios && ios.family === 'debian' && ios.codename === 'bookworm' && ios.full) || '12.12', vulns: DEB12, pkgs: PKGS.debianBase + ' ' + PKGS.nginxDebian },
      deb13: { family: 'debian', name: (ios && ios.family === 'debian' && ios.codename === 'trixie' && ios.full) || '13.8', vulns: DEB13, pkgs: PKGS.debianBase + ' ' + PKGS.nginxDebian },
      deb9: { family: 'debian', name: '9.13', eosl: true, vulns: DEB9, pkgs: PKGS.debianBase },
      alpineNow: { family: 'alpine', name: aver || ALPINE_NOW, vulns: [], pkgs: PKGS.alpineNow + (/nginx/.test(repo) ? ' ' + PKGS.nginxAlpine : '') },
      alpine321: { family: 'alpine', name: /^3\.21/.test(aver) ? aver : '3.21.3', eosl: true, vulns: ALPINE321, pkgs: PKGS.alpine321 },
      alpine320: { family: 'alpine', name: /^3\.20/.test(aver) ? aver : '3.20.8', eosl: true, vulns: ALPINE320, pkgs: PKGS.alpine320 },
      ubuntu: { family: 'ubuntu', name: /22/.test(v) ? '22.04' : '24.04', vulns: UBUNTU, pkgs: PKGS.debianBase },
      oracle: { family: 'oracle', name: '9.6', vulns: [], pkgs: 'bash@5.1.8-9.el9 glibc@2.34-168.0.1.el9 openssl-libs@1:3.2.2-6.0.1.el9_5.1 libcurl-minimal@7.76.1-31.el9 zlib@1.2.11-40.el9' },
      distroless: { family: 'debian', name: '12.12', vulns: [], pkgs: 'base-files@12.4+deb12u12 libc6@2.36-9+deb12u10 netbase@6.4 tzdata@2025b-0+deb12u2' },
    }[base];
    if (OS) {
      prof.os = { family: OS.family, name: OS.name };
      prof.eosl = !!OS.eosl;
      prof.osVulns = OS.vulns;
      var osPkgText = OS.family === 'alpine' ? OS.pkgs.replace(/alpine-release@\S+/, 'alpine-release@' + OS.name + '-r0') : OS.pkgs;
      // The nginx packages in the template are 1.29.3 on trixie: make them match the scanned image
      // (nginx:1.30 ships nginx 1.30.x-1~trixie, nginx:1.21 ships 1.21.6-1~bullseye, and so on).
      if (/nginx/.test(repo) && /^\d+\.\d+\.\d+$/.test(String(v))) {
        var codename = { deb11: 'bullseye', deb12old: 'bookworm', deb12: 'bookworm', deb13: 'trixie' }[base];
        osPkgText = osPkgText.replace(/(nginx[\w-]*@)1\.29\.3/g, '$1' + v);
        if (codename) osPkgText = osPkgText.replace(/(nginx[\w-]*@[^\s]*)~trixie/g, '$1~' + codename);
      }
      prof.osPkgs = pkgList(osPkgText).concat(OS.vulns.map(function (x) { return { name: x.pkg, version: x.installed }; }));
      var seen = {};
      prof.osPkgs = prof.osPkgs.filter(function (p) { if (seen[p.name]) return false; seen[p.name] = 1; return true; });
    }
    if (/^python$/.test(repo)) prof.lang.push({ target: 'Python', type: 'python-pkg', vulns: /^3\.12/.test(v) ? PIP_OLD : PIP_NEW, pkgs: [{ name: 'pip', version: /^3\.12/.test(v) ? '25.0.1' : '25.2' }] });
    if (/^(redis|postgres)$/.test(repo) && !alpine) prof.lang.push({ target: 'usr/local/bin/gosu', type: 'gobinary', vulns: GOSU, pkgs: [{ name: 'github.com/tianon/gosu', version: '(devel)' }, { name: 'stdlib', version: 'v1.18.2' }] });
    return prof;
  }

  /* Secret rules (subset of trivy's builtin rules). */
  var SECRET_RULES = [
    { id: 'aws-access-key-id', category: 'AWS', title: 'AWS Access Key ID', severity: 'CRITICAL', re: /(?:A3T[A-Z0-9]|AKIA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA|ASIA)[A-Z0-9]{16}/g },
    { id: 'aws-secret-access-key', category: 'AWS', title: 'AWS Secret Access Key', severity: 'CRITICAL', re: /(?:aws)?_?(?:secret)?_?(?:access)?_?key["']?\s*(?::|=>|=)\s*["']?([A-Za-z0-9\/+=]{40})(?![A-Za-z0-9\/+=])/gi, group: 1 },
    { id: 'github-pat', category: 'GitHub', title: 'GitHub Personal Access Token', severity: 'CRITICAL', re: /ghp_[0-9a-zA-Z]{36}/g },
    { id: 'github-oauth', category: 'GitHub', title: 'GitHub OAuth Access Token', severity: 'CRITICAL', re: /gho_[0-9a-zA-Z]{36}/g },
    { id: 'github-app-token', category: 'GitHub', title: 'GitHub App Token', severity: 'CRITICAL', re: /(?:ghu|ghs)_[0-9a-zA-Z]{36}/g },
    { id: 'github-fine-grained-pat', category: 'GitHub', title: 'GitHub Fine-grained personal access tokens', severity: 'CRITICAL', re: /github_pat_[a-zA-Z0-9_]{82}/g },
    { id: 'gitlab-pat', category: 'GitLab', title: 'GitLab Personal Access Token', severity: 'CRITICAL', re: /glpat-[0-9a-zA-Z\-_]{20}/g },
    { id: 'slack-web-hook', category: 'Slack', title: 'Slack Webhook', severity: 'MEDIUM', re: /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9+\/]{44,46}/g },
    { id: 'stripe-secret-token', category: 'Stripe', title: 'Stripe Secret Key', severity: 'CRITICAL', re: /sk_(?:test|live)_[0-9a-zA-Z]{10,32}/g },
    { id: 'private-key', category: 'AsymmetricPrivateKey', title: 'Asymmetric Private Key', severity: 'HIGH', re: /-----BEGIN[ A-Z0-9_-]{0,100}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END[ A-Z0-9_-]{0,100}PRIVATE KEY(?: BLOCK)?-----/g, multiline: true },
    { id: 'jwt-token', category: 'JWT', title: 'JWT token', severity: 'MEDIUM', re: /\bey[a-zA-Z0-9]{17,}\.ey[a-zA-Z0-9\/\\_-]{17,}\.(?:[a-zA-Z0-9\/\\_-]{10,}={0,2})?/g },
  ];

  /* =====================================================================
   * Scan engine
   * ===================================================================== */

  var states = new WeakMap();
  function state(ctx) {
    var key = (ctx && ctx.world) || FALLBACK;
    var s = states.get(key);
    if (!s) { s = { db: 0, checks: 0 }; states.set(key, s); }
    return s;
  }
  var FALLBACK = {};

  function stamp(ctx) { return U.isoTime(T.now(ctx)); }
  function logger(ctx, quiet) {
    return function (level, msg, kv) {
      if (quiet && level !== 'FATAL') return;
      var line = stamp(ctx) + '\t' + level + '\t' + msg + (kv ? '\t' + kv : '');
      if (ctx.isTTY) {
        var c = { INFO: 'blue', WARN: 'yellow', FATAL: 'red', ERROR: 'red' }[level];
        ctx.err([{ t: stamp(ctx) + '\t' }, { t: level, c: c }, { t: '\t' + msg + (kv ? '\t' + kv : '') }]);
      } else ctx.err(line);
    };
  }

  async function ensureDB(ctx, log, opts) {
    var s = state(ctx);
    if (s.db || opts.skipDbUpdate) {
      if (!s.db && opts.skipDbUpdate) { log('FATAL', 'Fatal error', 'run error: init error: DB error: failed to download vulnerability DB: --skip-db-update cannot be specified on the first run'); return false; }
      return true;
    }
    log('INFO', '[vulndb] Need to update DB');
    log('INFO', '[vulndb] Downloading vulnerability DB...');
    log('INFO', '[vulndb] Downloading artifact...', 'repo="mirror.gcr.io/aquasec/trivy-db:2"');
    await ctx.sleep(1800);
    if (!opts.quiet && !opts.noProgress) ctx.err('84.37 MiB / 84.37 MiB [' + T.repeat('-', 58) + '] 100.00% 21.39 MiB p/s 4.1s');
    log('INFO', '[vulndb] Artifact successfully downloaded', 'repo="mirror.gcr.io/aquasec/trivy-db:2"');
    s.db = T.now(ctx);
    return true;
  }

  async function ensureChecks(ctx, log, opts) {
    var s = state(ctx);
    if (s.checks) return;
    log('INFO', '[misconfig] Need to update the checks bundle');
    log('INFO', '[misconfig] Downloading the checks bundle...');
    await ctx.sleep(300);
    if (!opts.quiet && !opts.noProgress) ctx.err('166.94 KiB / 166.94 KiB [' + T.repeat('-', 58) + '] 100.00% ? p/s 100ms');
    s.checks = T.now(ctx);
  }

  function primaryURL(id) {
    if (/^TEMP-/.test(id)) return 'https://security-tracker.debian.org/tracker/' + id;
    return 'https://avd.aquasec.com/nvd/' + id.toLowerCase();
  }

  function cvss(id, sev) {
    var base = { CRITICAL: 9.1, HIGH: 7.5, MEDIUM: 5.3, LOW: 3.3, UNKNOWN: 0 }[sev] || 0;
    return Math.round((base + (U.hashString(id) % 8) / 10) * 10) / 10;
  }

  function purlFor(type, name, version, os) {
    var enc = encodeURIComponent(version).replace(/%3A/gi, '%3A');
    if (type === 'debian') return 'pkg:deb/debian/' + name + '@' + enc + '?arch=amd64&distro=debian-' + os.name;
    if (type === 'ubuntu') return 'pkg:deb/ubuntu/' + name + '@' + enc + '?arch=amd64&distro=ubuntu-' + os.name;
    if (type === 'alpine') return 'pkg:apk/alpine/' + name + '@' + enc + '?arch=x86_64&distro=' + os.name;
    if (type === 'oracle') return 'pkg:rpm/oracle/' + name + '@' + enc + '?arch=x86_64&distro=oracle-' + os.name;
    if (type === 'python-pkg' || type === 'pip') return 'pkg:pypi/' + name + '@' + version;
    if (type === 'npm') return 'pkg:npm/' + name + '@' + version;
    if (type === 'gobinary') return 'pkg:golang/' + name + '@' + version;
    return 'pkg:generic/' + name + '@' + version;
  }

  function toVuln(row, type, os) {
    return {
      VulnerabilityID: row.id, PkgID: row.pkg + '@' + row.installed, PkgName: row.pkg,
      PkgIdentifier: { PURL: purlFor(type, row.pkg, row.installed, os || {}), UID: U.hexDigest(row.pkg + row.installed, 16) },
      InstalledVersion: row.installed, FixedVersion: row.fixed || undefined, Status: row.status || (row.fixed ? 'fixed' : 'affected'),
      SeveritySource: type === 'debian' ? 'debian' : type === 'alpine' ? 'nvd' : type === 'gobinary' || type === 'python-pkg' || type === 'pip' || type === 'npm' ? 'ghsa' : 'nvd',
      PrimaryURL: primaryURL(row.id),
      DataSource: dataSource(type),
      Title: row.title, Description: row.title + '.', Severity: row.severity,
      CVSS: row.id.indexOf('CVE') === 0 ? { nvd: { V3Score: cvss(row.id, row.severity) } } : undefined,
      PublishedDate: /^CVE-(\d{4})/.test(row.id) ? RegExp.$1 + '-0' + (1 + U.hashString(row.id) % 9) + '-1' + (U.hashString(row.id) % 9) + 'T15:15:00Z' : undefined,
    };
  }

  function dataSource(type) {
    return {
      debian: { ID: 'debian', Name: 'Debian Security Tracker', URL: 'https://salsa.debian.org/security-tracker-team/security-tracker' },
      alpine: { ID: 'alpine', Name: 'Alpine Secdb', URL: 'https://secdb.alpinelinux.org/' },
      ubuntu: { ID: 'ubuntu', Name: 'Ubuntu CVE Tracker', URL: 'https://git.launchpad.net/ubuntu-cve-tracker' },
      'python-pkg': { ID: 'ghsa', Name: 'GitHub Security Advisory pip', URL: 'https://github.com/advisories?query=type%3Areviewed+ecosystem%3Apip' },
      pip: { ID: 'ghsa', Name: 'GitHub Security Advisory pip', URL: 'https://github.com/advisories?query=type%3Areviewed+ecosystem%3Apip' },
      npm: { ID: 'ghsa', Name: 'GitHub Security Advisory npm', URL: 'https://github.com/advisories?query=type%3Areviewed+ecosystem%3Anpm' },
      gobinary: { ID: 'govulndb', Name: 'The Go Vulnerability Database', URL: 'https://pkg.go.dev/vuln/' },
    }[type] || { ID: 'nvd', Name: 'NVD', URL: 'https://nvd.nist.gov' };
  }

  function cmpVersion(a, b) {
    var pa = String(a).replace(/^v/, '').split(/[.-]/), pb = String(b).replace(/^v/, '').split(/[.-]/);
    for (var i = 0; i < Math.max(pa.length, pb.length); i++) {
      var x = parseInt(pa[i] || '0', 10), y = parseInt(pb[i] || '0', 10);
      if (isNaN(x) || isNaN(y)) { if ((pa[i] || '') !== (pb[i] || '')) return (pa[i] || '') < (pb[i] || '') ? -1 : 1; continue; }
      if (x !== y) return x < y ? -1 : 1;
    }
    return 0;
  }

  function libVulns(type, pkgs) {
    var out = [];
    (pkgs || []).forEach(function (p) {
      (LIBS[type] || []).forEach(function (l) {
        if (l[0] === p.name.toLowerCase() && cmpVersion(p.version, l[1]) < 0) {
          out.push({ pkg: p.name, installed: p.version, id: l[2], severity: l[3], status: 'fixed', fixed: l[4], title: l[5] });
        }
      });
    });
    return out;
  }

  // Follow pushed images back to the catalog base they were built from.
  function ultimateBase(ref) {
    for (var i = 0; i < 8; i++) {
      var r = KS.images.resolve(ref);
      if (!r || r.error) return null;
      if (!r.def || !r.def.kubesimPushed) return r;
      var e = KS.registry.lookupTag(r.host + '/' + r.path, r.tag);
      if (!e || !e.base) return r;
      ref = e.base;
    }
    return null;
  }

  function imageSubject(ctx, ref) {
    var d = KS.docker.daemon(ctx.world);
    var rec = KS.docker.findImage(d, ref), n = KS.docker.norm(ref);
    if (!rec) {
      var got = KS.docker.remoteImage(ref, T.now(ctx));
      if (got.error) return { error: got.error, n: n };
      rec = got.record;
      rec = Object.assign({}, rec, { tags: [got.n.name] });
    }
    var base = ultimateBase(rec.baseRef);
    var prof = base ? profileFor(base.repo, base.tag, base.info) : profileFor('', '', null);
    var pip = (rec.packages || []).filter(function (p) { return p.type === 'pip'; });
    if (pip.length) {
      var py = prof.lang.filter(function (l) { return l.type === 'python-pkg'; })[0];
      if (!py) { py = { target: 'Python', type: 'python-pkg', vulns: [], pkgs: [] }; prof.lang.push(py); }
      py.pkgs = py.pkgs.concat(pip);
      py.vulns = py.vulns.concat(libVulns('pip', pip));
    }
    return { name: ref, rec: rec, profile: prof, n: n };
  }

  function sevCounts(vulns, sevs) {
    var c = {};
    (sevs || SEVS).forEach(function (s) { c[s] = 0; });
    vulns.forEach(function (v) { if (c[v.Severity] !== undefined) c[v.Severity] += 1; });
    return c;
  }

  function totalLine(list, sevs) {
    var c = sevCounts(list, sevs);
    var order = SEVS.filter(function (s) { return !sevs || sevs.indexOf(s) >= 0; });
    return 'Total: ' + list.length + ' (' + order.map(function (s) { return s + ': ' + c[s]; }).join(', ') + ')';
  }

  function sortVulns(list) {
    return list.sort(function (a, b) {
      if (a.PkgName !== b.PkgName) return a.PkgName < b.PkgName ? -1 : 1;
      var s = SEVS.indexOf(b.Severity) - SEVS.indexOf(a.Severity);
      if (s) return s;
      return a.VulnerabilityID < b.VulnerabilityID ? -1 : a.VulnerabilityID > b.VulnerabilityID ? 1 : 0;
    });
  }

  function filterVulns(list, o) {
    return list.filter(function (v) {
      if (o.severities && o.severities.indexOf(v.Severity) < 0) return false;
      if (o.ignoreUnfixed && !v.FixedVersion) return false;
      if (o.ignore && o.ignore[v.VulnerabilityID]) return false;
      return true;
    });
  }

  function imageResults(subject, o) {
    var prof = subject.profile, results = [];
    if (prof.os) {
      var type = prof.os.family;
      var vulns = sortVulns(filterVulns(prof.osVulns.map(function (r) { return toVuln(r, type, prof.os); }), o));
      var res = { Target: subject.name + ' (' + prof.os.family + ' ' + prof.os.name + ')', Class: 'os-pkgs', Type: type, Vulnerabilities: vulns };
      if (o.listAll) res.Packages = prof.osPkgs.map(function (p) { return { Name: p.name, Version: p.version }; });
      results.push(res);
    }
    prof.lang.forEach(function (l) {
      var v2 = sortVulns(filterVulns(l.vulns.map(function (r) { return toVuln(r, l.type, prof.os); }), o));
      results.push({ Target: l.target, Class: 'lang-pkgs', Type: l.type, Vulnerabilities: v2, pkgs: l.pkgs });
    });
    return results;
  }

  /* ---------------- rendering ---------------- */

  function titleCell(v) {
    var words = String(v.Title || v.Description || '').split(' ');
    var t = words.length >= 12 ? words.slice(0, 12).join(' ') + '...' : words.join(' ');
    return t + '\n' + v.PrimaryURL;
  }

  function sevColorFor(ctx, col) {
    return function (i, raw) { return i === col && ctx.isTTY ? T.SEV_COLOR[raw] || null : null; };
  }

  function summaryTable(ctx, rows, columns) {
    var header = ['Target', 'Type'].concat(columns.map(function (c) { return c.title; }));
    var body = rows.map(function (r) { return [r.target, r.type].concat(columns.map(function (c) { return r[c.key] === undefined ? '-' : String(r[c.key]); })); });
    var lines = ['', 'Report Summary', ''];
    lines = lines.concat(T.boxTable(header, body, { align: ['left', 'left'].concat(columns.map(function () { return 'center'; })), rowLines: false }));
    lines.push('Legend:', "- '-': Not scanned", "- '0': Clean (no security findings detected)", '');
    return lines;
  }

  function vulnSection(ctx, res, o) {
    var header = res.Class === 'os-pkgs' ? res.Target : res.Target + ' (' + res.Type + ')';
    var lines = ['', header, T.repeat('=', header.length), totalLine(res.Vulnerabilities || [], o.severities), ''];
    if (!(res.Vulnerabilities || []).length) return lines;
    var body = res.Vulnerabilities.map(function (v) {
      return [v.PkgName, v.VulnerabilityID, v.Severity, v.Status, v.InstalledVersion, v.FixedVersion || '', titleCell(v)];
    });
    var tbl = T.boxTable(['Library', 'Vulnerability', 'Severity', 'Status', 'Installed Version', 'Fixed Version', 'Title'], body, {
      merge: [0, 2, 3, 4, 5], maxWidth: [0, 0, 0, 0, 0, 0, 60], colors: ctx.isTTY, color: sevColorFor(ctx, 2),
    });
    return lines.concat(tbl);
  }

  function emitText(ctx, o, lines) {
    if (o.output) {
      var text = lines.map(function (l) { return KS.fmt && KS.fmt.toText ? KS.fmt.toText(l) : (typeof l === 'string' ? l : l.map(function (s) { return s.t; }).join('')); }).join('\n') + '\n';
      var err = T.writeFile(ctx, o.output, text);
      if (err) { ctx.err('open ' + o.output + ': ' + err); return false; }
      return true;
    }
    lines.forEach(function (l) { ctx.out(l); });
    return true;
  }

  function jsonReport(ctx, artifactName, artifactType, results, meta) {
    var clean = results.map(function (r) {
      var o = { Target: r.Target, Class: r.Class, Type: r.Type };
      if (r.Packages) o.Packages = r.Packages;
      if (r.Vulnerabilities && r.Vulnerabilities.length) o.Vulnerabilities = r.Vulnerabilities;
      if (r.Secrets && r.Secrets.length) o.Secrets = r.Secrets;
      if (r.MisconfSummary) o.MisconfSummary = r.MisconfSummary;
      if (r.Misconfigurations && r.Misconfigurations.length) o.Misconfigurations = r.Misconfigurations;
      return o;
    });
    return JSON.stringify({
      SchemaVersion: 2, Trivy: { Version: VERSION }, ReportID: U.uid(U.rng('report' + T.now(ctx) + artifactName)),
      CreatedAt: T.isoNano(T.now(ctx)), ArtifactID: T.sha('artifact:' + artifactName), ArtifactName: artifactName, ArtifactType: artifactType,
      Metadata: meta || {}, Results: clean,
    }, null, 2);
  }

  function imageMeta(subject) {
    var rec = subject.rec, prof = subject.profile;
    var m = { Size: rec.size };
    if (prof.os) m.OS = Object.assign({ Family: prof.os.family, Name: prof.os.name }, prof.eosl ? { EOSL: true } : {});
    m.ImageID = rec.id;
    m.DiffIDs = rec.layers.map(function (l) { return T.sha('diff:' + l.digest); });
    m.RepoTags = rec.tags.slice();
    m.RepoDigests = rec.digests.slice();
    m.ImageConfig = { architecture: 'amd64', created: U.isoTime(rec.created), os: 'linux', config: rec.config };
    return m;
  }

  function sarifReport(results, artifact) {
    var rules = [], idx = {}, out = [];
    results.forEach(function (r) {
      (r.Vulnerabilities || []).forEach(function (v) {
        if (idx[v.VulnerabilityID] === undefined) {
          idx[v.VulnerabilityID] = rules.length;
          var score = v.CVSS ? v.CVSS.nvd.V3Score : 0;
          rules.push({
            id: v.VulnerabilityID, name: 'OsPackageVulnerability', shortDescription: { text: v.Title }, fullDescription: { text: v.Description },
            defaultConfiguration: { level: sarifLevel(v.Severity) }, helpUri: v.PrimaryURL,
            help: { text: 'Vulnerability ' + v.VulnerabilityID + '\nSeverity: ' + v.Severity + '\nPackage: ' + v.PkgName + '\nFixed Version: ' + (v.FixedVersion || '') + '\nLink: [' + v.VulnerabilityID + '](' + v.PrimaryURL + ')\n' + v.Description },
            properties: { precision: 'very-high', 'security-severity': String(score.toFixed ? score.toFixed(1) : score), tags: ['vulnerability', 'security', v.Severity] },
          });
        }
        out.push({
          ruleId: v.VulnerabilityID, ruleIndex: idx[v.VulnerabilityID], level: sarifLevel(v.Severity),
          message: { text: 'Package: ' + v.PkgName + '\nInstalled Version: ' + v.InstalledVersion + '\nVulnerability ' + v.VulnerabilityID + '\nSeverity: ' + v.Severity + '\nFixed Version: ' + (v.FixedVersion || '') + '\nLink: [' + v.VulnerabilityID + '](' + v.PrimaryURL + ')' },
          locations: [{ physicalLocation: { artifactLocation: { uri: artifact, uriBaseId: 'ROOTPATH' }, region: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 1 } }, message: { text: artifact + ': ' + v.PkgID } }],
        });
      });
      (r.Misconfigurations || []).forEach(function (m) {
        if (idx[m.ID] === undefined) {
          idx[m.ID] = rules.length;
          rules.push({ id: m.ID, name: 'Misconfiguration', shortDescription: { text: m.Title }, fullDescription: { text: m.Description }, defaultConfiguration: { level: sarifLevel(m.Severity) }, helpUri: m.PrimaryURL, properties: { precision: 'very-high', 'security-severity': sevScore(m.Severity), tags: ['misconfiguration', 'security', m.Severity] } });
        }
        out.push({ ruleId: m.ID, ruleIndex: idx[m.ID], level: sarifLevel(m.Severity), message: { text: 'Artifact: ' + r.Target + '\nType: ' + r.Type + '\nVulnerability ' + m.ID + '\nSeverity: ' + m.Severity + '\nMessage: ' + m.Message + '\nLink: [' + m.ID + '](' + m.PrimaryURL + ')' }, locations: [{ physicalLocation: { artifactLocation: { uri: r.Target, uriBaseId: 'ROOTPATH' }, region: { startLine: m.CauseMetadata.StartLine || 1, startColumn: 1, endLine: m.CauseMetadata.EndLine || 1, endColumn: 1 } } }] });
      });
    });
    return JSON.stringify({
      version: '2.1.0', $schema: 'https://json.schemastore.org/sarif-2.1.0-rtm.5.json',
      runs: [{ tool: { driver: { fullName: 'Trivy Vulnerability Scanner', informationUri: 'https://github.com/aquasecurity/trivy', name: 'Trivy', rules: rules, version: VERSION } },
        results: out, columnKind: 'utf16CodeUnits', originalUriBaseIds: { ROOTPATH: { uri: 'file:///' } } }],
    }, null, 2);
  }
  function sarifLevel(sev) { return { CRITICAL: 'error', HIGH: 'error', MEDIUM: 'warning', LOW: 'note' }[sev] || 'none'; }
  function sevScore(sev) { return { CRITICAL: '9.5', HIGH: '8.0', MEDIUM: '5.5', LOW: '2.0' }[sev] || '0.0'; }

  function cyclonedx(ctx, subject, results) {
    var prof = subject.profile, rec = subject.rec, n = subject.n || { repo: subject.name };
    var digest = (rec.digests[0] || '').replace(/^.*@/, '');
    var rootPurl = 'pkg:oci/' + String(n.repo || subject.name).replace(/^.*\//, '') + (digest ? '@' + encodeURIComponent(digest) : '') + '?arch=amd64&repository_url=' + encodeURIComponent(n.full ? n.full : subject.name);
    var comps = [], deps = [], osRef = null;
    if (prof.os) {
      osRef = U.uid(U.rng('os' + subject.name));
      comps.push({ 'bom-ref': osRef, type: 'operating-system', name: prof.os.family, version: prof.os.name, properties: [{ name: 'aquasecurity:trivy:Class', value: 'os-pkgs' }, { name: 'aquasecurity:trivy:Type', value: prof.os.family }] });
      var osDeps = [];
      prof.osPkgs.forEach(function (p) {
        var purl = purlFor(prof.os.family, p.name, p.version, prof.os);
        osDeps.push(purl);
        comps.push({ 'bom-ref': purl, type: 'library', name: p.name, version: p.version, licenses: [{ license: { name: licenseOf(p.name) } }], purl: purl,
          properties: [{ name: 'aquasecurity:trivy:PkgID', value: p.name + '@' + p.version }, { name: 'aquasecurity:trivy:PkgType', value: prof.os.family }] });
      });
      deps.push({ ref: osRef, dependsOn: osDeps });
    }
    prof.lang.forEach(function (l) {
      (l.pkgs || []).forEach(function (p) {
        var purl = purlFor(l.type, p.name, p.version);
        comps.push({ 'bom-ref': purl, type: 'library', name: p.name, version: p.version, purl: purl, properties: [{ name: 'aquasecurity:trivy:PkgType', value: l.type }] });
      });
    });
    var vulns = [];
    results.forEach(function (r) {
      (r.Vulnerabilities || []).forEach(function (v) {
        vulns.push({ id: v.VulnerabilityID, source: { name: v.DataSource.ID, url: v.DataSource.URL }, ratings: [{ source: { name: v.SeveritySource }, severity: v.Severity.toLowerCase() }],
          description: v.Description, advisories: [{ url: v.PrimaryURL }], affects: [{ ref: v.PkgIdentifier.PURL, versions: [{ version: v.InstalledVersion, status: 'affected' }] }] });
      });
    });
    deps.unshift({ ref: rootPurl, dependsOn: osRef ? [osRef] : [] });
    return JSON.stringify({
      $schema: 'http://cyclonedx.org/schema/bom-1.6.schema.json', bomFormat: 'CycloneDX', specVersion: '1.6',
      serialNumber: 'urn:uuid:' + U.uid(U.rng('bom' + subject.name + T.now(ctx))), version: 1,
      metadata: {
        timestamp: U.isoTime(T.now(ctx)).replace('Z', '+00:00'),
        tools: { components: [{ type: 'application', manufacturer: { name: 'Aqua Security Software Ltd.' }, group: 'aquasecurity', name: 'trivy', version: VERSION }] },
        component: { 'bom-ref': rootPurl, type: 'container', name: subject.name, purl: rootPurl,
          properties: [{ name: 'aquasecurity:trivy:DiffID', value: T.sha('diff:' + ((rec.layers[0] || {}).digest || '')) }, { name: 'aquasecurity:trivy:ImageID', value: rec.id },
            { name: 'aquasecurity:trivy:RepoDigest', value: rec.digests[0] || '' }, { name: 'aquasecurity:trivy:RepoTag', value: rec.tags[0] || subject.name }, { name: 'aquasecurity:trivy:SchemaVersion', value: '2' }] },
      },
      components: comps, dependencies: deps, vulnerabilities: vulns,
    }, null, 2);
  }

  function licenseOf(name) {
    if (/^(musl|libssl|libcrypto|openssl|curl|libcurl|zlib|libexpat|ca-cert|c-ares|libxml2|libxslt|pcre2|brotli|zstd|nghttp2|tzdata|libidn2|libpsl)/.test(name)) return /^(libssl|libcrypto|openssl)/.test(name) ? 'Apache-2.0' : 'MIT';
    if (/^(busybox|bash|coreutils|tar|libc|apt|dpkg|grep|sed|gzip|util-linux|login|passwd|apk-tools|alpine)/.test(name)) return 'GPL-2.0-only';
    if (/^nginx/.test(name)) return 'BSD-2-Clause';
    return 'MIT';
  }

  function spdx(ctx, subject) {
    var prof = subject.profile;
    var pkgs = (prof.osPkgs || []).map(function (p, i) {
      return { name: p.name, SPDXID: 'SPDXRef-Package-' + U.hexDigest(p.name + p.version, 16), versionInfo: p.version, supplier: 'NOASSERTION', downloadLocation: 'NONE', filesAnalyzed: false,
        licenseConcluded: licenseOf(p.name), licenseDeclared: licenseOf(p.name), externalRefs: [{ referenceCategory: 'PACKAGE-MANAGER', referenceType: 'purl', referenceLocator: purlFor(prof.os ? prof.os.family : 'generic', p.name, p.version, prof.os || {}) }],
        primaryPackagePurpose: 'LIBRARY' };
    });
    return JSON.stringify({
      spdxVersion: 'SPDX-2.3', dataLicense: 'CC0-1.0', SPDXID: 'SPDXRef-DOCUMENT', name: subject.name,
      documentNamespace: 'http://trivy.dev/container_image/' + subject.name.replace(/[:@]/g, '-') + '-' + U.uid(U.rng('spdx' + subject.name)),
      creationInfo: { creators: ['Organization: aquasecurity', 'Tool: trivy-' + VERSION], created: U.isoTime(T.now(ctx)) },
      packages: pkgs, relationships: [{ spdxElementId: 'SPDXRef-DOCUMENT', relatedSpdxElement: 'SPDXRef-ContainerImage', relationshipType: 'DESCRIBES' }],
    }, null, 2);
  }

  /* =====================================================================
   * Misconfiguration checks (KSV for Kubernetes, DS for Dockerfiles)
   * ===================================================================== */

  var BASELINE_CAPS = toSet(['AUDIT_WRITE', 'CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'FSETID', 'KILL', 'MKNOD', 'NET_BIND_SERVICE', 'SETFCAP', 'SETGID', 'SETPCAP', 'SETUID', 'SYS_CHROOT']);
  function toSet(l) { var s = {}; l.forEach(function (x) { s[x] = 1; }); return s; }
  function sc(c) { return (c && c.securityContext) || {}; }
  function caps(c, key) { return ((sc(c).capabilities || {})[key] || []).map(function (x) { return String(x).toUpperCase(); }); }
  function podSc(w) { return (w.pod && w.pod.securityContext) || {}; }
  function seccompOk(t) { return t === 'RuntimeDefault' || t === 'Localhost'; }

  var KSV = [
    { id: 'KSV001', sev: 'MEDIUM', title: 'Can elevate its own privileges', scope: 'container',
      desc: 'A program inside the container can elevate its own privileges and run as root, which might give the program control over the container and node.',
      fails: function (c) { return sc(c).allowPrivilegeEscalation !== false; },
      msg: "Container '%c' of %k '%n' should set 'securityContext.allowPrivilegeEscalation' to false" },
    { id: 'KSV003', sev: 'LOW', title: 'Default capabilities: some containers do not drop all', scope: 'container',
      desc: 'The container should drop all default capabilities and add only those that are needed for its execution.',
      fails: function (c) { return caps(c, 'drop').indexOf('ALL') < 0; },
      msg: "Container '%c' of %k '%n' should add 'ALL' to 'securityContext.capabilities.drop'" },
    { id: 'KSV005', sev: 'HIGH', title: 'SYS_ADMIN capability added', scope: 'container',
      desc: 'SYS_ADMIN gives the processes running inside the container privileges that are equivalent to root.',
      fails: function (c) { return caps(c, 'add').indexOf('SYS_ADMIN') >= 0; },
      msg: "Container '%c' of %k '%n' should not include 'SYS_ADMIN' in 'securityContext.capabilities.add'" },
    { id: 'KSV008', sev: 'HIGH', title: 'Access to host IPC namespace', scope: 'pod',
      desc: 'Sharing the host’s IPC namespace allows container processes to communicate with processes on the host.',
      fails: function (w) { return w.pod.hostIPC === true; }, msg: "%k '%n' should not set '%p.hostIPC' to true" },
    { id: 'KSV009', sev: 'HIGH', title: 'Access to host network', scope: 'pod',
      desc: 'Sharing the host’s network namespace permits processes in the pod to communicate with processes bound to the host’s loopback adapter.',
      fails: function (w) { return w.pod.hostNetwork === true; }, msg: "%k '%n' should not set '%p.hostNetwork' to true" },
    { id: 'KSV010', sev: 'HIGH', title: 'Access to host PID', scope: 'pod',
      desc: 'Sharing the host’s PID namespace allows visibility on host processes, potentially leaking information such as environment variables and configuration.',
      fails: function (w) { return w.pod.hostPID === true; }, msg: "%k '%n' should not set '%p.hostPID' to true" },
    { id: 'KSV011', sev: 'LOW', title: 'CPU not limited', scope: 'container', desc: 'Enforcing CPU limits prevents DoS via resource exhaustion.',
      fails: function (c) { return !((c.resources || {}).limits || {}).cpu; }, msg: "Container '%c' of %k '%n' should set 'resources.limits.cpu'" },
    { id: 'KSV012', sev: 'MEDIUM', title: 'Runs as root user', scope: 'container',
      desc: "Force the running image to run as a non-root user to ensure least privileges.",
      fails: function (c, w) { return !(sc(c).runAsNonRoot === true || (podSc(w).runAsNonRoot === true && sc(c).runAsNonRoot !== false)); },
      msg: "Container '%c' of %k '%n' should set 'securityContext.runAsNonRoot' to true" },
    { id: 'KSV013', sev: 'MEDIUM', title: 'Image tag ":latest" used', scope: 'container',
      desc: "It is best to avoid using the ':latest' image tag when deploying containers in production. Doing so makes it hard to track which version of the image is running, and hard to roll back the version.",
      fails: function (c) { var img = String(c.image || ''); if (img.indexOf('@sha256:') > 0) return false; var p = KS.images.parseRef(img); return !p.error && (!p.explicitTag || p.tag === 'latest'); },
      msg: "Container '%c' of %k '%n' should specify an image tag" },
    { id: 'KSV014', sev: 'HIGH', title: 'Root file system is not read-only', scope: 'container',
      desc: 'An immutable root file system prevents applications from writing to their local disk. This can limit intrusions, as attackers will not be able to tamper with the file system or write foreign executables to disk.',
      fails: function (c) { return sc(c).readOnlyRootFilesystem !== true; }, msg: "Container '%c' of %k '%n' should set 'securityContext.readOnlyRootFilesystem' to true" },
    { id: 'KSV015', sev: 'LOW', title: 'CPU requests not specified', scope: 'container',
      desc: 'When containers have resource requests specified, the scheduler can make better decisions about which nodes to place pods on, and how to deal with resource contention.',
      fails: function (c) { return !((c.resources || {}).requests || {}).cpu; }, msg: "Container '%c' of %k '%n' should set 'resources.requests.cpu'" },
    { id: 'KSV016', sev: 'LOW', title: 'Memory requests not specified', scope: 'container',
      desc: 'When containers have memory requests specified, the scheduler can make better decisions about which nodes to place pods on, and how to deal with resource contention.',
      fails: function (c) { return !((c.resources || {}).requests || {}).memory; }, msg: "Container '%c' of %k '%n' should set 'resources.requests.memory'" },
    { id: 'KSV017', sev: 'HIGH', title: 'Privileged container', scope: 'container',
      desc: 'Privileged containers share namespaces with the host system and do not offer any security. They should be used exclusively for system containers that require high privileges.',
      fails: function (c) { return sc(c).privileged === true; }, msg: "Container '%c' of %k '%n' should set 'securityContext.privileged' to false" },
    { id: 'KSV018', sev: 'LOW', title: 'Memory not limited', scope: 'container', desc: 'Enforcing memory limits prevents DoS via resource exhaustion.',
      fails: function (c) { return !((c.resources || {}).limits || {}).memory; }, msg: "Container '%c' of %k '%n' should set 'resources.limits.memory'" },
    { id: 'KSV020', sev: 'LOW', title: 'Runs with UID <= 10000', scope: 'container',
      desc: 'Force the container to run with user ID > 10000 to avoid conflicts with the host’s user table.',
      fails: function (c, w) { var u = sc(c).runAsUser !== undefined ? sc(c).runAsUser : podSc(w).runAsUser; return !(u > 10000); },
      msg: "Container '%c' of %k '%n' should set 'securityContext.runAsUser' > 10000" },
    { id: 'KSV021', sev: 'LOW', title: 'Runs with GID <= 10000', scope: 'container',
      desc: 'Force the container to run with group ID > 10000 to avoid conflicts with the host’s user table.',
      fails: function (c, w) { var g = sc(c).runAsGroup !== undefined ? sc(c).runAsGroup : podSc(w).runAsGroup; return !(g > 10000); },
      msg: "Container '%c' of %k '%n' should set 'securityContext.runAsGroup' > 10000" },
    { id: 'KSV022', sev: 'MEDIUM', title: 'Non-default capabilities added', scope: 'container',
      desc: 'Adding NET_RAW or capabilities beyond the default set must be disallowed.',
      fails: function (c) { return caps(c, 'add').some(function (x) { return !BASELINE_CAPS[x]; }); },
      msg: "Container '%c' of %k '%n' should not set 'securityContext.capabilities.add'" },
    { id: 'KSV023', sev: 'MEDIUM', title: 'hostPath volumes mounted', scope: 'pod',
      desc: 'According to pod security standard "HostPath Volumes", HostPath volumes must be forbidden.',
      fails: function (w) { return (w.pod.volumes || []).some(function (v) { return v && v.hostPath; }); }, msg: "%k '%n' should not set '%p.volumes.hostPath'" },
    { id: 'KSV030', sev: 'LOW', title: 'Runtime/Default Seccomp profile not set', scope: 'pod',
      desc: "According to pod security standard 'Seccomp', the RuntimeDefault seccomp profile must be required, or allow specific additional profiles.",
      fails: function (w) { return !seccompOk((podSc(w).seccompProfile || {}).type) && w.containers.some(function (c) { return !seccompOk((sc(c).seccompProfile || {}).type); }); },
      msg: "Either Pod or Container should set 'securityContext.seccompProfile.type' to 'RuntimeDefault'" },
    { id: 'KSV104', sev: 'MEDIUM', title: 'Seccomp policies disabled', scope: 'container',
      desc: 'A program inside the container can bypass Seccomp protection policies.',
      fails: function (c, w) { return !(sc(c).seccompProfile || podSc(w).seccompProfile); },
      msg: 'container "%c" of %lk "%n" in "%ns" namespace should specify a seccomp profile' },
    { id: 'KSV106', sev: 'LOW', title: 'Container capabilities must only include NET_BIND_SERVICE', scope: 'container',
      desc: 'Containers must drop ALL capabilities, and are only permitted to add back the NET_BIND_SERVICE capability.',
      fails: function (c) { return caps(c, 'drop').indexOf('ALL') < 0 || caps(c, 'add').some(function (x) { return x !== 'NET_BIND_SERVICE'; }); },
      msg: 'container should drop all' },
    { id: 'KSV110', sev: 'LOW', title: 'The default namespace should not be used', scope: 'resource',
      desc: 'ensure that default namespace should not be used',
      fails: function (w) { return w.ns === 'default'; }, msg: '%lk %n in default namespace should set metadata.namespace to a non-default namespace' },
    { id: 'KSV117', sev: 'MEDIUM', title: 'Prevent binding to privileged ports', scope: 'pod',
      desc: 'The ports which are lower than 1024 receive and transmit various sensitive and privileged data. Allowing containers to use them can bring serious implications.',
      fails: function (w) { return w.containers.some(function (c) { return (c.ports || []).some(function (p) { return p && p.containerPort < 1024; }); }); },
      msg: '%lk %n in %ns namespace should not set %p.containers.ports.containerPort to less than 1024' },
    { id: 'KSV118', sev: 'HIGH', title: 'Default security context configured', scope: 'container',
      desc: 'Security context controls the allocation of security parameters for the pod/container/volume, ensuring the appropriate level of protection. Relying on default security context may expose vulnerabilities to potential attacks that rely on privileged access.',
      fails: function (c) { return !c.securityContext || !Object.keys(c.securityContext).length; },
      msg: 'container %c in %ns namespace is using the default security context' },
    { id: 'KSV118', sev: 'HIGH', title: 'Default security context configured', scope: 'pod',
      desc: 'Security context controls the allocation of security parameters for the pod/container/volume, ensuring the appropriate level of protection. Relying on default security context may expose vulnerabilities to potential attacks that rely on privileged access.',
      fails: function (w) { return !w.pod.securityContext || !Object.keys(w.pod.securityContext).length; },
      msg: '%lk %n in %ns namespace is using the default security context, which allows root privileges' },
  ];
  var KSV_TOTAL = 95;

  var WORKLOAD_KINDS = { Pod: 'spec', Deployment: 'spec.template.spec', StatefulSet: 'spec.template.spec', DaemonSet: 'spec.template.spec',
    ReplicaSet: 'spec.template.spec', Job: 'spec.template.spec', ReplicationController: 'spec.template.spec', CronJob: 'spec.jobTemplate.spec.template.spec' };

  function workloadOf(obj) {
    if (!obj || !WORKLOAD_KINDS[obj.kind]) return null;
    var path = WORKLOAD_KINDS[obj.kind];
    var pod = path.split('.').reduce(function (o, k) { return o ? o[k] : undefined; }, obj);
    if (!pod) return null;
    return {
      kind: obj.kind, name: (obj.metadata || {}).name || '', ns: (obj.metadata || {}).namespace || 'default', pod: pod, path: path,
      containers: (pod.initContainers || []).concat(pod.containers || []).filter(Boolean),
    };
  }

  function fmtMsg(tpl, w, c) {
    return tpl.replace(/%lk/g, w.kind.toLowerCase()).replace(/%k/g, w.kind).replace(/%ns/g, w.ns).replace(/%n/g, w.name)
      .replace(/%c/g, c ? c.name : '').replace(/%p/g, w.path);
  }

  function avdId(id) { return 'AVD-' + id.slice(0, id.search(/\d/)) + '-' + ('0000' + id.slice(id.search(/\d/))).slice(-4); }

  function ksvFindings(obj) {
    var w = workloadOf(obj);
    if (!w) return { findings: [], total: 7 };
    var out = [];
    KSV.forEach(function (chk) {
      if (chk.scope === 'container') {
        w.containers.forEach(function (c) { if (chk.fails(c, w)) out.push({ chk: chk, container: c.name, message: fmtMsg(chk.msg, w, c), scope: 'container' }); });
      } else if (chk.fails(w)) out.push({ chk: chk, message: fmtMsg(chk.msg, w, null), scope: chk.scope });
    });
    return { findings: out, total: KSV_TOTAL };
  }

  /* Locate YAML documents and container items in raw text (1-based line numbers). */
  function splitDocs(text) {
    var lines = String(text).split('\n'), docs = [], start = 0;
    for (var i = 0; i <= lines.length; i++) {
      if (i === lines.length || /^---\s*$/.test(lines[i])) {
        var body = lines.slice(start, i);
        if (body.join('').trim()) docs.push({ start: start + 1, end: i, lines: body, text: body.join('\n') });
        start = i + 1;
      }
    }
    return docs;
  }

  function indentOf(l) { return l.match(/^\s*/)[0].length; }

  function trimRange(all, s, e) {
    e = Math.min(e, all.length);
    while (e > s && (!all[e - 1].trim() || /^\s*#/.test(all[e - 1]))) e--;
    return [s, e];
  }

  function locate(doc, allLines) {
    var lines = doc.lines, base = doc.start, out = { doc: trimRange(allLines, doc.start, doc.end), containers: {}, spec: null };
    for (var i = 0; i < lines.length; i++) {
      var m = /^(\s*)(?:- )?(containers|initContainers):\s*$/.exec(lines[i]);
      if (m) {
        var keyIndent = m[1].length + (/^\s*- /.test(lines[i]) ? 2 : 0), itemIndent = -1, cur = null;
        for (var j = i + 1; j <= lines.length; j++) {
          var l = lines[j];
          if (j < lines.length && (!l.trim() || /^\s*#/.test(l))) continue;
          var ind = j < lines.length ? indentOf(l) : -1;
          var isItem = j < lines.length && /^\s*- /.test(l);
          if (itemIndent < 0 && isItem && ind >= keyIndent) itemIndent = ind;
          if (j === lines.length || ind < itemIndent || (ind === itemIndent && !isItem) || (itemIndent < 0 && ind <= keyIndent)) {
            if (cur) out.containers[cur.name] = trimRange(allLines, cur.start, base + j - 1);
            break;
          }
          if (isItem && ind === itemIndent) {
            if (cur) out.containers[cur.name] = trimRange(allLines, cur.start, base + j - 1);
            cur = { start: base + j, name: '' };
          }
          var nm = /^\s*(?:- )?name:\s*["']?([^"'\s#]+)/.exec(l);
          if (cur && nm && !cur.name && (indentOf(l) === itemIndent || indentOf(l) === itemIndent + 2)) cur.name = nm[1];
        }
      }
      var sm = /^(\s*)spec:\s*$/.exec(lines[i]);
      if (sm) {
        var si = sm[1].length, end = lines.length;
        for (var k = i + 1; k < lines.length; k++) { if (lines[k].trim() && !/^\s*#/.test(lines[k]) && indentOf(lines[k]) <= si) { end = k; break; } }
        out.spec = trimRange(allLines, base + i, base + end - 1);
      }
    }
    return out;
  }

  function codeLines(allLines, range, mask) {
    var s = range[0], e = range[1], out = [];
    var show = [];
    for (var i = s; i <= e; i++) show.push(i);
    if (show.length > 20) show = show.slice(0, 10).concat([null]).concat(show.slice(-9));
    show.forEach(function (n, idx) {
      if (n === null) { out.push('  ..   '); return; }
      var marker = s === e ? '[' : n === s ? '┌' : n === e ? '└' : '│';
      var text = allLines[n - 1] || '';
      out.push(T.padStart(String(n), 4) + ' ' + marker + ' ' + (mask ? mask(text) : text));
    });
    return out;
  }

  /* Dockerfile checks */
  function dsFindings(text) {
    var instrs = [], lines = String(text).split('\n'), buf = '', start = 0;
    lines.forEach(function (raw, i) {
      if (!buf && (/^\s*#/.test(raw) || !raw.trim())) return;
      if (!buf) start = i + 1;
      if (/\\\s*$/.test(raw)) { buf += raw.replace(/\\\s*$/, ' '); return; }
      buf += raw;
      var m = /^\s*(\S+)\s*([\s\S]*)$/.exec(buf);
      instrs.push({ instr: m[1].toUpperCase(), args: m[2].trim(), start: start, end: i + 1 });
      buf = '';
    });
    var out = [];
    var froms = instrs.filter(function (x) { return x.instr === 'FROM'; });
    froms.forEach(function (f) {
      var img = f.args.split(/\s+/).filter(function (p) { return !/^--/.test(p); })[0] || '';
      var p = KS.images.parseRef(img);
      if (img !== 'scratch' && !p.error && img.indexOf('@') < 0 && (!p.explicitTag || p.tag === 'latest') && !froms.some(function (o) { return new RegExp('\\s+as\\s+' + img + '$', 'i').test(o.args); })) {
        out.push({ id: 'DS001', sev: 'MEDIUM', title: "':latest' tag used", desc: "When using a 'FROM' statement you should use a specific tag to avoid uncontrolled behavior when the image is updated.", message: "Specify a tag in the 'FROM' statement for image '" + p.repo + "'", range: [f.start, f.end] });
      }
    });
    var lastFrom = froms[froms.length - 1];
    var users = instrs.filter(function (x) { return x.instr === 'USER' && (!lastFrom || x.start > lastFrom.start); });
    if (!users.length) out.push({ id: 'DS002', sev: 'HIGH', title: "Image user should not be 'root'", desc: "Running containers with 'root' user can lead to a container escape situation. It is a best practice to run containers as non-root users, which can be done by adding a 'USER' statement to the Dockerfile.", message: 'Specify at least 1 USER command in Dockerfile with non-root user as argument', range: null });
    else if (/^(root|0)(:|$)/.test(users[users.length - 1].args)) out.push({ id: 'DS002', sev: 'HIGH', title: "Image user should not be 'root'", desc: "Running containers with 'root' user can lead to a container escape situation.", message: "Last USER command in Dockerfile should not be 'root'", range: [users[users.length - 1].start, users[users.length - 1].end] });
    instrs.forEach(function (x) {
      if (x.instr === 'ADD' && !/https?:\/\/|\.tar(\.gz)?\s/.test(x.args)) out.push({ id: 'DS005', sev: 'LOW', title: 'ADD instead of COPY', desc: "You should use COPY instead of ADD unless you want to extract a tar file. Note that an ADD command will extract a tar file, which adds the risk of Zip-based vulnerabilities. Accordingly, it is advised to use a COPY command, which does not extract tar files.", message: "Consider using 'COPY " + x.args + "' command instead of 'ADD " + x.args + "'", range: [x.start, x.end] });
      if (x.instr === 'RUN' && /apt-get\s+(-\S+\s+)*install/.test(x.args) && !/--no-install-recommends/.test(x.args)) out.push({ id: 'DS029', sev: 'HIGH', title: "'apt-get' missing '--no-install-recommends'", desc: "'apt-get' install should use '--no-install-recommends' to minimize image size.", message: "'--no-install-recommends' flag is missed: '" + x.args + "'", range: [x.start, x.end] });
      if (x.instr === 'RUN' && /apk\s+add/.test(x.args) && !/--no-cache/.test(x.args)) out.push({ id: 'DS025', sev: 'HIGH', title: "'apk add' is missing '--no-cache'", desc: "You should use 'apk add' with '--no-cache' to clean package cached data and reduce image size.", message: "'--no-cache' is missed: " + x.args, range: [x.start, x.end] });
    });
    if (!instrs.some(function (x) { return x.instr === 'HEALTHCHECK'; })) out.push({ id: 'DS026', sev: 'LOW', title: 'No HEALTHCHECK defined', desc: 'You should add HEALTHCHECK instruction in your docker container images to perform the health check on running containers.', message: 'Add HEALTHCHECK instruction in your Dockerfile', range: null });
    return { findings: out, total: 27 };
  }

  function isDockerfile(path) { var b = path.replace(/^.*\//, ''); return /^Dockerfile(\..+)?$|\.Dockerfile$|^Containerfile$/.test(b); }

  // Scan one file for misconfigurations. Returns { target, type, findings: [...trivy-shaped], tests } | null
  function configScanFile(ctx, absPath, display) {
    var r = T.readFile(ctx, absPath);
    if (!r.ok) return null;
    var allLines = r.text.split('\n');
    if (isDockerfile(absPath)) {
      var ds = dsFindings(r.text);
      return { target: display, type: 'dockerfile', tests: ds.total, lines: allLines, findings: ds.findings.map(function (f) { return misconf(f.id, f.sev, f.title, f.desc, f.message, f.range, 'dockerfile'); }) };
    }
    if (!/\.(ya?ml|json)$/i.test(absPath)) return null;
    var docs = splitDocs(r.text), found = [], tests = 0, isK8s = false;
    docs.forEach(function (doc) {
      var obj;
      try { obj = /\.json$/i.test(absPath) ? JSON.parse(doc.text) : (KS.yaml.parse(doc.text) || [])[0]; } catch (e) { return; }
      if (!obj || typeof obj !== 'object' || !obj.apiVersion || !obj.kind) return;
      isK8s = true;
      var res = ksvFindings(obj), loc = locate(doc, allLines);
      tests += res.total;
      res.findings.forEach(function (f) {
        var range = f.scope === 'container' ? loc.containers[f.container] : f.scope === 'pod' ? (loc.spec || loc.doc) : loc.doc;
        found.push(misconf(f.chk.id, f.chk.sev, f.chk.title, f.chk.desc, f.message, range || loc.doc, 'kubernetes'));
      });
    });
    if (!isK8s) return null;
    found.sort(function (a, b) { return a.ID < b.ID ? -1 : a.ID > b.ID ? 1 : (a.CauseMetadata.StartLine || 0) - (b.CauseMetadata.StartLine || 0); });
    return { target: display, type: 'kubernetes', tests: tests, lines: allLines, findings: found };
  }

  function misconf(id, sev, title, desc, message, range, type) {
    var lower = id.toLowerCase();
    return {
      Type: type === 'dockerfile' ? 'Dockerfile Security Check' : 'Kubernetes Security Check', ID: avdId(id), AVDID: avdId(id), Title: title, Description: desc,
      Message: message, Namespace: 'builtin.' + type + '.' + id, Query: 'data.builtin.' + type + '.' + id + '.deny', Resolution: title,
      Severity: sev, PrimaryURL: 'https://avd.aquasec.com/misconfig/' + lower, References: ['https://avd.aquasec.com/misconfig/' + lower], Status: 'FAIL',
      CauseMetadata: { Provider: type === 'dockerfile' ? 'Dockerfile' : 'Kubernetes', Service: 'general', StartLine: range ? range[0] : 0, EndLine: range ? range[1] : 0 },
      shortId: id,
    };
  }

  function misconfSection(ctx, res, o) {
    var header = res.target + ' (' + res.type + ')';
    var list = res.filtered;
    var c = sevCounts(list.map(function (m) { return { Severity: m.Severity }; }), o.severities);
    var order = SEVS.filter(function (s) { return !o.severities || o.severities.indexOf(s) >= 0; });
    var failedIds = {};
    res.findings.forEach(function (m) { failedIds[m.ID] = 1; });
    var lines = ['', header, T.repeat('=', header.length),
      'Tests: ' + res.tests + ' (SUCCESSES: ' + Math.max(0, res.tests - Object.keys(failedIds).length) + ', FAILURES: ' + res.findings.length + ')',
      'Failures: ' + list.length + ' (' + order.map(function (s) { return s + ': ' + c[s]; }).join(', ') + ')', ''];
    list.forEach(function (m) {
      var head = m.ID + ' (' + m.Severity + '): ' + m.Message;
      lines.push(ctx.isTTY ? [{ t: m.ID + ' (' }, { t: m.Severity, c: T.SEV_COLOR[m.Severity] }, { t: '): ' + m.Message }] : head);
      lines.push(T.repeat('═', 40));
      lines.push(m.Description);
      lines.push('');
      lines.push('See ' + m.PrimaryURL);
      lines.push(T.repeat('─', 40));
      if (m.CauseMetadata.StartLine) {
        var s = m.CauseMetadata.StartLine, e = m.CauseMetadata.EndLine;
        lines.push(' ' + res.target + ':' + s + (e !== s ? '-' + e : ''));
        lines.push(T.repeat('─', 40));
        lines = lines.concat(codeLines(res.lines, [s, e]));
        lines.push(T.repeat('─', 40));
      }
      lines.push('', '');
    });
    return lines;
  }

  /* =====================================================================
   * Secret scanning
   * ===================================================================== */

  function lineOf(text, offset) { return text.slice(0, offset).split('\n').length; }

  function secretScan(text) {
    var found = [];
    SECRET_RULES.forEach(function (rule) {
      rule.re.lastIndex = 0;
      var m;
      while ((m = rule.re.exec(text)) !== null) {
        var secret = rule.group ? m[rule.group] : m[0];
        var off = m.index + (rule.group ? m[0].indexOf(secret) : 0);
        if (found.some(function (f) { return off >= f.offset && off < f.offset + f.match.length; })) continue;
        found.push({ rule: rule, match: secret, offset: off, start: lineOf(text, off), end: lineOf(text, off + secret.length) });
      }
    });
    return found.sort(function (a, b) { return a.offset - b.offset; });
  }

  function maskLine(text, all, lineNo) {
    var lines = text.split('\n'), starts = [0];
    for (var i = 0; i < lines.length; i++) starts.push(starts[i] + lines[i].length + 1);
    var line = lines[lineNo - 1] || '', ls = starts[lineNo - 1];
    all.forEach(function (f) {
      var a = Math.max(f.offset, ls), b = Math.min(f.offset + f.match.length, ls + line.length);
      if (a < b) line = line.slice(0, a - ls) + T.repeat('*', b - a) + line.slice(b - ls);
    });
    return line;
  }

  function secretSection(ctx, target, text, found, o) {
    var list = found.filter(function (f) { return (!o.severities || o.severities.indexOf(f.rule.severity) >= 0) && !(o.ignore && o.ignore[f.rule.id]); });
    var header = target + ' (secrets)';
    var lines = ['', header, T.repeat('=', header.length), totalLine(list.map(function (f) { return { Severity: f.rule.severity }; }), o.severities), ''];
    var all = text.split('\n');
    list.forEach(function (f) {
      var head = f.rule.severity + ': ' + f.rule.category + ' (' + f.rule.id + ')';
      lines.push(ctx.isTTY ? [{ t: f.rule.severity, c: T.SEV_COLOR[f.rule.severity] }, { t: ': ' + f.rule.category + ' (' + f.rule.id + ')' }] : head);
      lines.push(T.repeat('═', 40));
      lines.push(f.rule.title);
      lines.push(T.repeat('─', 40));
      lines.push(' ' + target + ':' + f.start + (f.end !== f.start ? '-' + f.end : '') + ' (offset: ' + f.offset + ' bytes)');
      lines.push(T.repeat('─', 40));
      for (var n = Math.max(1, f.start - 2); n <= Math.min(all.length, f.end + 2); n++) {
        if (n === all.length && !all[n - 1]) break;
        var mk = n >= f.start && n <= f.end ? (f.start === f.end ? '[' : n === f.start ? '┌' : n === f.end ? '└' : '│') : ' ';
        lines.push(T.padStart(String(n), 4) + ' ' + mk + ' ' + maskLine(text, found, n));
      }
      lines.push(T.repeat('─', 40), '', '');
    });
    return { lines: lines, list: list };
  }

  function secretJson(target, found) {
    return found.map(function (f) {
      return { RuleID: f.rule.id, Category: f.rule.category, Severity: f.rule.severity, Title: f.rule.title, StartLine: f.start, EndLine: f.end, Match: T.repeat('*', f.match.length), Offset: f.offset };
    });
  }

  /* =====================================================================
   * CLI
   * ===================================================================== */

  var SCAN_SPEC = {
    str: ['severity', 'format', 'output', 'exit-code', 'scanners', 'ignorefile', 'timeout', 'cache-dir', 'pkg-types', 'report', 'include-namespaces',
      'exclude-namespaces', 'table-mode', 'skip-dirs', 'skip-files', 'platform', 'input', 'template', 'compliance', 'misconfig-scanners', 'kubeconfig',
      'namespace', 'vex', 'image-src', 'db-repository', 'checks-bundle-repository', 'config', 'k8s-version', 'tolerations'],
    bool: ['ignore-unfixed', 'quiet', 'no-progress', 'skip-db-update', 'download-db-only', 'list-all-pkgs', 'debug', 'skip-version-check', 'disable-node-collector',
      'offline-scan', 'skip-check-update', 'dependency-tree', 'insecure', 'help', 'exit-on-eol', 'download-java-db-only', 'skip-java-db-update', 'all', 'scan-cache', 'vuln-db', 'checks-bundle'],
    alias: { s: 'severity', f: 'format', o: 'output', q: 'quiet', d: 'debug', n: 'namespace', t: 'template', h: 'help', c: 'config', a: 'all' },
  };
  var FORMATS = ['table', 'json', 'template', 'sarif', 'cyclonedx', 'spdx', 'spdx-json', 'github', 'cosign-vuln'];

  function fatal(ctx, msg) {
    logger(ctx, false)('FATAL', 'Fatal error', msg);
    return 1;
  }

  function readIgnore(ctx, path) {
    var r = T.readFile(ctx, path || '.trivyignore');
    if (!r.ok) return {};
    var ig = {};
    r.text.split('\n').forEach(function (l) {
      l = l.replace(/#.*/, '').trim();
      if (!l) return;
      var id = l.split(/\s+/)[0];
      ig[id] = 1;
      var m = /^(?:AVD-)?([A-Z]+)-?0*(\d+)$/.exec(id);
      if (m) { ig[m[1] + ('000' + m[2]).slice(-3)] = 1; ig['AVD-' + m[1] + '-' + ('0000' + m[2]).slice(-4)] = 1; }
    });
    return ig;
  }

  function scanOptions(ctx, args, cmd) {
    var o = T.parseArgs(args, SCAN_SPEC);
    if (o.unknown.length) return { error: fatalText(ctx, 'unknown flag: ' + o.unknown[0], cmd) };
    if (o.missing) return { error: fatalText(ctx, 'flag needs an argument: ' + o.missing, cmd) };
    var f = o.flags, opt = { positional: o.positional, flags: f };
    if (f.severity) {
      opt.severities = String(f.severity).toUpperCase().split(',').map(function (s) { return s.trim(); }).filter(Boolean);
      var bad = opt.severities.filter(function (s) { return SEVS.indexOf(s) < 0; })[0];
      if (bad) return { error: fatal(ctx, 'flag error: unable to parse severity: "' + bad + '": unknown severity option: ' + bad) };
    }
    opt.format = f.format || 'table';
    if (FORMATS.indexOf(opt.format) < 0) return { error: fatal(ctx, 'flag error: report flag error: unknown format: ' + opt.format) };
    if (f['exit-code'] !== undefined) {
      opt.exitCode = parseInt(f['exit-code'], 10);
      if (isNaN(opt.exitCode)) return { error: fatalText(ctx, 'invalid argument "' + f['exit-code'] + '" for "--exit-code" flag: strconv.ParseInt: parsing "' + f['exit-code'] + '": invalid syntax', cmd) };
    }
    opt.ignoreUnfixed = !!f['ignore-unfixed'];
    opt.output = f.output;
    opt.quiet = !!f.quiet;
    opt.noProgress = !!f['no-progress'];
    opt.skipDbUpdate = !!f['skip-db-update'];
    opt.listAll = !!f['list-all-pkgs'];
    opt.tableMode = f['table-mode'] || 'summary,detailed';
    opt.scannersGiven = !!f.scanners;
    opt.scanners = toSet(String(f.scanners || '').split(',').map(function (s) { return s.trim(); }).filter(Boolean).map(function (s) { return s === 'config' ? 'misconfig' : s; }));
    opt.ignore = readIgnore(ctx, f.ignorefile);
    return opt;
  }

  function fatalText(ctx, msg, cmd) {
    ctx.err('Error: ' + msg);
    ctx.err("See 'trivy " + (cmd || '') + " --help' for usage.".replace('  ', ' '));
    return 1;
  }

  function scanLogs(log, opt, defaults) {
    var s = opt.scannersGiven ? opt.scanners : toSet(defaults);
    if (s.vuln) log('INFO', '[vuln] Vulnerability scanning is enabled');
    if (s.misconfig) log('INFO', '[misconfig] Misconfiguration scanning is enabled');
    if (s.secret) {
      log('INFO', '[secret] Secret scanning is enabled');
      log('INFO', "[secret] If your scanning is slow, please try '--scanners vuln' to disable secret scanning");
      log('INFO', '[secret] Please see ' + DOCS + '/guide/scanner/secret#recommendation for faster secret detection');
    }
    return s;
  }

  function finish(ctx, opt, found) {
    return opt.exitCode && found ? opt.exitCode : 0;
  }

  function showSummary(opt) { return opt.tableMode.indexOf('summary') >= 0; }
  function showDetail(opt) { return opt.tableMode.indexOf('detailed') >= 0; }

  async function cmdImage(ctx, args) {
    var opt = scanOptions(ctx, args, 'image');
    if (opt.error !== undefined) return opt.error;
    var log = logger(ctx, opt.quiet);
    if (opt.flags['download-db-only']) { await ensureDB(ctx, log, opt); return 0; }
    var ref = opt.positional[0];
    if (!ref) return fatal(ctx, 'flag error: requires at least 1 arg(s), only received 0');
    var sbom = opt.format === 'cyclonedx' || opt.format === 'spdx' || opt.format === 'spdx-json';
    if (sbom && !opt.scannersGiven) {
      log('INFO', "'--format " + opt.format + "' disables security scanning. Specify '--scanners vuln' explicitly if you want to include vulnerabilities in the " + (opt.format === 'cyclonedx' ? 'CycloneDX' : 'SPDX') + ' report.');
      opt.scanners = {};
      opt.scannersGiven = true;
    }
    var needDb = !opt.scannersGiven || opt.scanners.vuln;
    if (needDb && !(await ensureDB(ctx, log, opt))) return 1;
    var sc = scanLogs(log, opt, ['vuln', 'secret']);
    var subject = imageSubject(ctx, ref);
    if (subject.error) {
      await ctx.sleep(800);
      var n = subject.n || { name: ref, host: 'docker.io', path: ref, tag: 'latest' };
      var remote = /manifest unknown/.test(subject.error) ? 'GET https://' + (n.host === 'docker.io' ? 'index.docker.io' : n.host) + '/v2/' + n.path + '/manifests/' + n.tag + ': MANIFEST_UNKNOWN: manifest unknown; unknown tag=' + n.tag
        : /no such host/.test(subject.error) ? 'Get "https://' + n.host + '/v2/": dial tcp: lookup ' + n.host + ': no such host'
          : 'GET https://' + (n.host === 'docker.io' ? 'index.docker.io' : n.host) + '/v2/' + n.path + '/manifests/' + n.tag + ': UNAUTHORIZED: authentication required; [map[Action:pull Class: Name:' + n.path + ' Type:repository]]';
      return fatal(ctx, 'run error: image scan error: scan error: unable to initialize a scan service: unable to initialize an image scan service: unable to find the specified image "' + ref +
        '" in ["docker" "containerd" "podman" "remote"]: 4 errors occurred:\n\t* docker error: unable to inspect the image (' + ref + '): Error response from daemon: No such image: ' + n.name +
        '\n\t* containerd error: containerd socket not found: /run/containerd/containerd.sock\n\t* podman error: unable to initialize Podman client: no podman socket found: stat /run/user/1000/podman/podman.sock: no such file or directory\n\t* remote error: ' + remote + '\n');
    }
    await ctx.sleep(1200);
    var prof = subject.profile;
    if (prof.os) {
      log('INFO', 'Detected OS', 'family="' + prof.os.family + '" version="' + prof.os.name + '"');
      if (prof.eosl) {
        log('WARN', 'This OS version is no longer supported by the distribution', 'family="' + prof.os.family + '" version="' + prof.os.name + '"');
        log('WARN', 'The vulnerability detection may be insufficient because security updates are not provided');
      }
      if (sc.vuln) {
        var osv = prof.os.family === 'alpine' ? 'os_version="' + prof.os.name.split('.').slice(0, 2).join('.') + '" repository="' + prof.os.name.split('.').slice(0, 2).join('.') + '"' : 'os_version="' + prof.os.name.split('.')[0] + '"';
        log('INFO', '[' + prof.os.family + '] Detecting vulnerabilities...', osv + ' pkg_num=' + prof.osPkgs.length);
      }
    } else {
      log('WARN', "No OS package is detected. Make sure you haven't deleted any files that contain information about the installed packages.");
      log('WARN', 'e.g. files under "/lib/apk/db/", "/var/lib/dpkg/" and "/var/lib/rpm"');
    }
    log('INFO', 'Number of language-specific files', 'num=' + prof.lang.length);
    if (sc.vuln) prof.lang.forEach(function (l) { log('INFO', '[' + l.type + '] Detecting vulnerabilities...'); });
    var results = sc.vuln ? imageResults(subject, opt) : imageResults(subject, Object.assign({}, opt, { severities: ['NONE'] }));
    if (sc.vuln && prof.os && prof.os.family === 'debian' && prof.osVulns.length) log('WARN', 'Using severities from other vendors for some vulnerabilities. Read ' + DOCS + '/guide/scanner/vulnerability#severity-selection for details.');
    var count = results.reduce(function (a, r) { return a + (r.Vulnerabilities || []).length; }, 0);
    var text;
    if (opt.format === 'json') text = jsonReport(ctx, ref, 'container_image', results, imageMeta(subject));
    else if (opt.format === 'sarif') text = sarifReport(results, (subject.n && subject.n.path) || ref);
    else if (opt.format === 'cyclonedx') text = cyclonedx(ctx, subject, sc.vuln ? results : []);
    else if (opt.format === 'spdx-json' || opt.format === 'spdx') text = spdx(ctx, subject);
    if (text !== undefined) {
      if (opt.output) { var e = T.writeFile(ctx, opt.output, text + '\n'); if (e) return fatal(ctx, 'unable to write results: ' + e); }
      else ctx.out(text);
      return finish(ctx, opt, count);
    }
    var lines = [];
    if (showSummary(opt)) {
      var cols = [];
      if (sc.vuln) cols.push({ title: 'Vulnerabilities', key: 'v' });
      if (sc.secret) cols.push({ title: 'Secrets', key: 's' });
      lines = lines.concat(summaryTable(ctx, results.map(function (r) { return { target: r.Target, type: r.Type, v: sc.vuln ? (r.Vulnerabilities || []).length : undefined }; }), cols));
    }
    if (showDetail(opt) && sc.vuln) results.forEach(function (r) { lines = lines.concat(vulnSection(ctx, r, opt)); });
    emitText(ctx, opt, lines);
    return finish(ctx, opt, count);
  }

  function configTargets(ctx, target) {
    var st = ctx.fs.stat(target);
    if (!st) return null;
    if (st.type !== 'dir') return [{ abs: ctx.fs.resolve(target), display: target.replace(/^\.\//, '') }];
    var base = ctx.fs.resolve(target);
    return T.walk(ctx, base, { skip: function (n) { return n === '.git' || n === 'node_modules'; } })
      .map(function (rel) { return { abs: base.replace(/\/$/, '') + '/' + rel, display: rel }; });
  }

  function filterMisconf(list, opt) {
    return list.filter(function (m) {
      if (opt.severities && opt.severities.indexOf(m.Severity) < 0) return false;
      if (opt.ignore[m.ID] || opt.ignore[m.shortId]) return false;
      return true;
    });
  }

  async function cmdConfig(ctx, args) {
    var opt = scanOptions(ctx, args, 'config');
    if (opt.error !== undefined) return opt.error;
    var log = logger(ctx, opt.quiet);
    var target = opt.positional[0];
    if (!target) return fatal(ctx, 'flag error: requires at least 1 arg(s), only received 0');
    var files = configTargets(ctx, target);
    if (!files) return fatal(ctx, 'run error: fs scan error: scan error: scan failed: failed analysis: walk dir error: lstat ' + ctx.fs.resolve(target) + ': no such file or directory');
    log('INFO', '[misconfig] Misconfiguration scanning is enabled');
    await ensureChecks(ctx, log, opt);
    await ctx.sleep(400);
    var results = files.map(function (f) { return configScanFile(ctx, f.abs, f.display); }).filter(Boolean);
    log('INFO', 'Detected config files', 'num=' + results.length);
    results.forEach(function (r) { r.filtered = filterMisconf(r.findings, opt); });
    var count = results.reduce(function (a, r) { return a + r.filtered.length; }, 0);
    return reportMisconf(ctx, opt, target, results, count);
  }

  function reportMisconf(ctx, opt, target, results, count) {
    if (opt.format === 'json' || opt.format === 'sarif') {
      var res = results.map(function (r) {
        return { Target: r.target, Class: 'config', Type: r.type, MisconfSummary: { Successes: Math.max(0, r.tests - r.findings.length), Failures: r.filtered.length },
          Misconfigurations: r.filtered.map(function (m) { var c = Object.assign({}, m); delete c.shortId; return c; }) };
      });
      var text = opt.format === 'json' ? jsonReport(ctx, target, 'filesystem', res, {}) : sarifReport(res, target);
      if (opt.output) T.writeFile(ctx, opt.output, text + '\n'); else ctx.out(text);
      return finish(ctx, opt, count);
    }
    var lines = [];
    if (showSummary(opt)) lines = lines.concat(summaryTable(ctx, results.map(function (r) { return { target: r.target, type: r.type, m: r.filtered.length }; }), [{ title: 'Misconfigurations', key: 'm' }]));
    if (showDetail(opt)) results.forEach(function (r) { if (r.filtered.length) lines = lines.concat(misconfSection(ctx, r, opt)); });
    emitText(ctx, opt, lines);
    return finish(ctx, opt, count);
  }

  function parseLock(name, text) {
    var pkgs = [];
    if (/requirements.*\.txt$/.test(name)) {
      text.split('\n').forEach(function (l) {
        var m = /^\s*([A-Za-z0-9_.-]+)\s*==\s*([\w.]+)/.exec(l);
        if (m) pkgs.push({ name: m[1].toLowerCase(), version: m[2] });
      });
      return { type: 'pip', pkgs: pkgs };
    }
    if (/package-lock\.json$/.test(name)) {
      try {
        var j = JSON.parse(text);
        Object.keys(j.packages || {}).forEach(function (k) { if (k) pkgs.push({ name: k.replace(/^.*node_modules\//, ''), version: j.packages[k].version }); });
        Object.keys(j.dependencies || {}).forEach(function (k) { if (!pkgs.some(function (p) { return p.name === k; })) pkgs.push({ name: k, version: j.dependencies[k].version }); });
      } catch (e) { /* ignore broken lock files */ }
      return { type: 'npm', pkgs: pkgs };
    }
    return null;
  }

  async function cmdFs(ctx, args) {
    var opt = scanOptions(ctx, args, 'fs');
    if (opt.error !== undefined) return opt.error;
    var log = logger(ctx, opt.quiet);
    var target = opt.positional[0];
    if (!target) return fatal(ctx, 'flag error: requires at least 1 arg(s), only received 0');
    var files = configTargets(ctx, target);
    if (!files) return fatal(ctx, 'run error: fs scan error: scan error: scan failed: failed analysis: walk dir error: lstat ' + ctx.fs.resolve(target) + ': no such file or directory');
    var want = opt.scannersGiven ? opt.scanners : toSet(['vuln', 'secret']);
    if (want.vuln && !(await ensureDB(ctx, log, opt))) return 1;
    scanLogs(log, opt, ['vuln', 'secret']);
    if (want.misconfig) await ensureChecks(ctx, log, opt);
    await ctx.sleep(500);
    var vulnRes = [], secretRes = [], confRes = [];
    files.forEach(function (f) {
      var r = T.readFile(ctx, f.abs);
      if (!r.ok) return;
      if (want.vuln) {
        var lock = parseLock(f.display, r.text);
        if (lock) vulnRes.push({ Target: f.display, Class: 'lang-pkgs', Type: lock.type, Vulnerabilities: sortVulns(filterVulns(libVulns(lock.type, lock.pkgs).map(function (x) { return toVuln(x, lock.type); }), opt)) });
      }
      if (want.secret) {
        var found = secretScan(r.text);
        if (found.length) secretRes.push({ target: f.display, text: r.text, found: found });
      }
      if (want.misconfig) {
        var c = configScanFile(ctx, f.abs, f.display);
        if (c) { c.filtered = filterMisconf(c.findings, opt); confRes.push(c); }
      }
    });
    if (want.vuln) {
      log('INFO', 'Number of language-specific files', 'num=' + vulnRes.length);
      vulnRes.forEach(function (r) { log('INFO', '[' + r.Type + '] Detecting vulnerabilities...'); });
    }
    if (want.misconfig) log('INFO', 'Detected config files', 'num=' + confRes.length);
    var secretOut = secretRes.map(function (s) { var sec = secretSection(ctx, s.target, s.text, s.found, opt); return { target: s.target, lines: sec.lines, list: sec.list, found: s.found }; });
    var count = vulnRes.reduce(function (a, r) { return a + r.Vulnerabilities.length; }, 0) + secretOut.reduce(function (a, s) { return a + s.list.length; }, 0) +
      confRes.reduce(function (a, r) { return a + r.filtered.length; }, 0);
    if (opt.format === 'json') {
      var res = vulnRes.slice();
      confRes.forEach(function (r) { res.push({ Target: r.target, Class: 'config', Type: r.type, Misconfigurations: r.filtered }); });
      secretOut.forEach(function (s) { res.push({ Target: s.target, Class: 'secret', Secrets: secretJson(s.target, s.list) }); });
      var text = jsonReport(ctx, target, 'filesystem', res, {});
      if (opt.output) T.writeFile(ctx, opt.output, text + '\n'); else ctx.out(text);
      return finish(ctx, opt, count);
    }
    var lines = [];
    if (showSummary(opt)) {
      var cols = [];
      if (want.vuln) cols.push({ title: 'Vulnerabilities', key: 'v' });
      if (want.secret) cols.push({ title: 'Secrets', key: 's' });
      if (want.misconfig) cols.push({ title: 'Misconfigurations', key: 'm' });
      var rowsOut = vulnRes.map(function (r) { return { target: r.Target, type: r.Type, v: r.Vulnerabilities.length }; })
        .concat(confRes.map(function (r) { return { target: r.target, type: r.type, m: r.filtered.length }; }))
        .concat(secretOut.map(function (s) { return { target: s.target, type: 'text', s: s.list.length }; }));
      lines = lines.concat(summaryTable(ctx, rowsOut, cols));
    }
    if (showDetail(opt)) {
      vulnRes.forEach(function (r) { lines = lines.concat(vulnSection(ctx, r, opt)); });
      confRes.forEach(function (r) { if (r.filtered.length) lines = lines.concat(misconfSection(ctx, r, opt)); });
      secretOut.forEach(function (s) { if (s.list.length) lines = lines.concat(s.lines); });
    }
    emitText(ctx, opt, lines);
    return finish(ctx, opt, count);
  }

  /* trivy k8s --report summary */
  function workloadList(cluster, nsFilter) {
    var out = [];
    ['Deployment', 'StatefulSet', 'DaemonSet', 'CronJob', 'Job', 'Pod'].forEach(function (kind) {
      var items = [];
      try { items = cluster.all(kind, null) || []; } catch (e) { items = []; }
      items.forEach(function (o) {
        var refs = (o.metadata.ownerReferences || []).filter(function (r) { return r.controller; });
        if ((kind === 'Pod' || kind === 'Job') && refs.length) return;
        if (nsFilter && !nsFilter(o.metadata.namespace)) return;
        out.push(o);
      });
    });
    return out;
  }

  function imagesOf(obj) {
    var w = workloadOf(obj);
    return w ? w.containers.map(function (c) { return c.image; }) : [];
  }

  function vulnCountsFor(ctx, images, ignoreUnfixed) {
    var c = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, UNKNOWN: 0 };
    images.forEach(function (img) {
      var s = imageSubject(ctx, img);
      if (s.error) return;
      imageResults(s, { ignoreUnfixed: ignoreUnfixed }).forEach(function (r) { (r.Vulnerabilities || []).forEach(function (v) { c[v.Severity] += 1; }); });
    });
    return c;
  }

  function k8sTable(title, rows) {
    var cols = ['C', 'H', 'M', 'L', 'U'];
    var groups = rows.length && rows[0].groups ? rows[0].groups.map(function (g) { return g.title; }) : [];
    var nsW = Math.max(9, Math.max.apply(null, rows.map(function (r) { return r.ns.length; }).concat([0]))) + 2;
    var resW = Math.max(8, Math.max.apply(null, rows.map(function (r) { return r.res.length; }).concat([0]))) + 2;
    var cellW = rows.reduce(function (w, r) { r.groups.forEach(function (g) { cols.forEach(function (k) { w = Math.max(w, String(g.c[k] || '').length + 2); }); }); return w; }, 3);
    var groupW = cellW * 5 + 4;
    function center(t, w) { var l = Math.floor((w - t.length) / 2); return T.padEnd(T.repeat(' ', l) + t, w); }
    var hz = function (w) { return T.repeat('─', w); };
    var lines = [title];
    lines.push('┌' + hz(nsW) + '┬' + hz(resW) + groups.map(function () { return '┬' + hz(groupW); }).join('') + '┐');
    lines.push('│' + center('Namespace', nsW) + '│' + center('Resource', resW) + groups.map(function (g) { return '│' + center(g, groupW); }).join('') + '│');
    lines.push('│' + T.repeat(' ', nsW) + '│' + T.repeat(' ', resW) + groups.map(function () { return '├' + cols.map(function () { return hz(cellW); }).join('┬'); }).join('') + '┤');
    lines.push('│' + T.repeat(' ', nsW) + '│' + T.repeat(' ', resW) + groups.map(function () { return '│' + cols.map(function (k) { return center(k, cellW); }).join('│'); }).join('') + '│');
    lines.push('├' + hz(nsW) + '┼' + hz(resW) + groups.map(function () { return '┼' + cols.map(function () { return hz(cellW); }).join('┼'); }).join('') + '┤');
    rows.forEach(function (r) {
      lines.push('│ ' + T.padEnd(r.ns, nsW - 1) + '│ ' + T.padEnd(r.res, resW - 1) + r.groups.map(function (g) {
        return '│' + cols.map(function (k) { return center(g.c[k] ? String(g.c[k]) : '', cellW); }).join('│');
      }).join('') + '│');
    });
    lines.push('└' + hz(nsW) + '┴' + hz(resW) + groups.map(function () { return '┴' + cols.map(function () { return hz(cellW); }).join('┴'); }).join('') + '┘');
    lines.push('Severities: C=CRITICAL H=HIGH M=MEDIUM L=LOW U=UNKNOWN');
    return lines;
  }

  async function cmdK8s(ctx, args) {
    var opt = scanOptions(ctx, args, 'k8s');
    if (opt.error !== undefined) return opt.error;
    var log = logger(ctx, opt.quiet);
    var cluster = ctx.cluster;
    if (!cluster || cluster.started === false) return fatal(ctx, 'get k8s artifacts error: running node-collector job: Get "https://192.168.49.2:8443/api?timeout=32s": dial tcp 192.168.49.2:8443: connect: connection refused');
    var report = opt.flags.report || 'all';
    if (!(await ensureDB(ctx, log, opt))) return 1;
    if (!opt.flags['disable-node-collector']) {
      log('INFO', 'Node scanning is enabled');
      log('INFO', "If you want to disable Node scanning via an in-cluster Job, please try '--disable-node-collector' to disable the Node-Collector job.");
    }
    log('INFO', 'Scanning K8s...', 'K8s="minikube"');
    var incl = opt.flags['include-namespaces'] ? toSet(opt.flags['include-namespaces'].split(',')) : null;
    var excl = opt.flags['exclude-namespaces'] ? toSet(opt.flags['exclude-namespaces'].split(',')) : {};
    var nsOk = function (ns) { return (!incl || incl[ns]) && !excl[ns]; };
    var list = workloadList(cluster, nsOk);
    await ctx.sleep(2000 + list.length * 300);
    var rowsW = list.map(function (o) {
      var mis = ksvFindings(o).findings;
      var mc = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, UNKNOWN: 0 };
      mis.forEach(function (f) { mc[f.chk.sev] += 1; });
      var vc = vulnCountsFor(ctx, imagesOf(o), opt.ignoreUnfixed);
      var pick = function (c) { return { C: c.CRITICAL, H: c.HIGH, M: c.MEDIUM, L: c.LOW, U: c.UNKNOWN }; };
      return { ns: o.metadata.namespace, res: o.kind + '/' + o.metadata.name, groups: [{ title: 'Vulnerabilities', c: pick(vc) }, { title: 'Misconfigurations', c: pick(mc) }, { title: 'Secrets', c: {} }] };
    }).sort(function (a, b) { return a.ns === b.ns ? (a.res < b.res ? -1 : 1) : (a.ns < b.ns ? -1 : 1); });
    var rbac = [];
    try { rbac = (cluster.all('ClusterRole', null) || []).filter(function (r) { return /^(cluster-admin|admin|edit|system:controller:.*)$/.test(r.metadata.name) || (r.metadata.labels || {})['kubernetes.io/bootstrapping'] !== 'rbac-defaults'; }).slice(0, 12); } catch (e) { rbac = []; }
    var rowsR = rbac.map(function (r) {
      var wildcard = (r.rules || []).some(function (x) { return (x.verbs || []).indexOf('*') >= 0 || (x.resources || []).indexOf('*') >= 0; });
      var secrets = (r.rules || []).some(function (x) { return (x.resources || []).indexOf('secrets') >= 0; });
      return { ns: '', res: 'ClusterRole/' + r.metadata.name, groups: [{ title: 'RBAC Assessment', c: { C: (wildcard ? 1 : 0) + (secrets ? 1 : 0), H: secrets ? 1 : 0 } }] };
    }).filter(function (r) { return r.groups[0].c.C || r.groups[0].c.H; });
    var lines = ['', 'Summary Report for minikube', T.repeat('=', 27), '', ''];
    lines = lines.concat(k8sTable('Workload Assessment', rowsW));
    if (rowsR.length) lines = lines.concat(['', '']).concat(k8sTable('RBAC Assessment', rowsR));
    if (report !== 'summary') lines.push('', "Use '--report summary' for a short overview, or '--format json' for the full report.");
    if (opt.format === 'json') {
      ctx.out(JSON.stringify({ ClusterName: 'minikube', Resources: list.map(function (o) { return { Namespace: o.metadata.namespace, Kind: o.kind, Name: o.metadata.name }; }) }, null, 2));
      return 0;
    }
    emitText(ctx, opt, lines);
    var anyFound = rowsW.some(function (r) { return r.groups.some(function (g) { return Object.keys(g.c).some(function (k) { return g.c[k]; }); }); });
    return finish(ctx, opt, anyFound ? 1 : 0);
  }

  async function cmdSbom(ctx, args) {
    var opt = scanOptions(ctx, args, 'sbom');
    if (opt.error !== undefined) return opt.error;
    var log = logger(ctx, opt.quiet);
    var file = opt.positional[0];
    if (!file) return fatal(ctx, 'flag error: requires at least 1 arg(s), only received 0');
    var r = T.readFile(ctx, file);
    if (!r.ok) return fatal(ctx, 'run error: sbom scan error: scan error: scan failed: failed analysis: SBOM decode error: open ' + file + ': no such file or directory');
    var doc;
    try { doc = JSON.parse(r.text); } catch (e) { return fatal(ctx, 'run error: sbom scan error: failed to detect SBOM format: unknown format'); }
    if (doc.bomFormat !== 'CycloneDX' && !doc.spdxVersion) return fatal(ctx, 'run error: sbom scan error: failed to detect SBOM format: unknown format');
    if (!(await ensureDB(ctx, log, opt))) return 1;
    log('INFO', 'Detected SBOM format', 'format="' + (doc.bomFormat ? 'cyclonedx-json' : 'spdx-json') + '"');
    var comps = doc.components || (doc.packages || []).map(function (p) { return { name: p.name, version: p.versionInfo, type: 'library' }; });
    var osComp = comps.filter(function (c) { return c.type === 'operating-system'; })[0];
    var have = {};
    comps.forEach(function (c) { have[c.name + '@' + c.version] = 1; });
    var all = DEB11.concat(DEB12, DEB12_OLD, DEB13, DEB9, ALPINE320, ALPINE321, UBUNTU);
    var seen = {};
    var vulns = all.filter(function (v) { var k = v.pkg + v.installed + v.id; if (!have[v.pkg + '@' + v.installed] || seen[k]) return false; seen[k] = 1; return true; });
    var os = osComp ? { family: osComp.name, name: osComp.version } : null;
    if (os) log('INFO', 'Detected OS', 'family="' + os.family + '" version="' + os.name + '"');
    var results = [];
    if (os) results.push({ Target: file + ' (' + os.family + ' ' + os.name + ')', Class: 'os-pkgs', Type: os.family, Vulnerabilities: sortVulns(filterVulns(vulns.map(function (v) { return toVuln(v, os.family, os); }), opt)) });
    var pip = comps.filter(function (c) { return /^pkg:pypi\//.test(c.purl || ''); }).map(function (c) { return { name: c.name, version: c.version }; });
    if (pip.length) results.push({ Target: 'Python', Class: 'lang-pkgs', Type: 'python-pkg', Vulnerabilities: sortVulns(filterVulns(libVulns('pip', pip).map(function (v) { return toVuln(v, 'python-pkg'); }), opt)) });
    var count = results.reduce(function (a, x) { return a + x.Vulnerabilities.length; }, 0);
    if (opt.format === 'json') { ctx.out(jsonReport(ctx, file, 'cyclonedx', results, {})); return finish(ctx, opt, count); }
    var lines = showSummary(opt) ? summaryTable(ctx, results.map(function (x) { return { target: x.Target, type: x.Type, v: x.Vulnerabilities.length }; }), [{ title: 'Vulnerabilities', key: 'v' }]) : [];
    if (showDetail(opt)) results.forEach(function (x) { lines = lines.concat(vulnSection(ctx, x, opt)); });
    emitText(ctx, opt, lines);
    return finish(ctx, opt, count);
  }

  function cmdVersion(ctx, args) {
    var s = state(ctx);
    var o = T.parseArgs(args, { str: ['format'], alias: { f: 'format' } });
    var dbTime = s.db ? s.db - 4 * 3600e3 + 77e3 : 0;
    if (o.flags.format === 'json') {
      var j = { Version: VERSION };
      if (s.db) j.VulnerabilityDB = { Version: 2, NextUpdate: T.isoNano(dbTime + 86400e3), UpdatedAt: T.isoNano(dbTime), DownloadedAt: T.isoNano(s.db) };
      ctx.out(JSON.stringify(j, null, 2));
      return 0;
    }
    ctx.out('Version: ' + VERSION);
    if (s.db) {
      var fmt = function (ms) { return T.isoNano(ms).replace('T', ' ').replace('Z', ' +0000 UTC'); };
      ctx.out('Vulnerability DB:');
      ctx.out('  Version: 2');
      ctx.out('  UpdatedAt: ' + fmt(dbTime));
      ctx.out('  NextUpdate: ' + fmt(dbTime + 86400e3));
      ctx.out('  DownloadedAt: ' + fmt(s.db));
    }
    if (s.checks) {
      ctx.out('Check Bundle:');
      ctx.out('  Digest: ' + T.sha('checks-bundle:' + VERSION));
      ctx.out('  DownloadedAt: ' + T.isoNano(s.checks).replace('T', ' ').replace('Z', ' +0000 UTC'));
    }
    return 0;
  }

  function cmdClean(ctx, args) {
    var o = T.parseArgs(args, SCAN_SPEC);
    var s = state(ctx), log = logger(ctx, false);
    if (!o.flags.all && !o.flags['scan-cache'] && !o.flags['vuln-db'] && !o.flags['checks-bundle']) return fatal(ctx, 'no clean option is specified');
    if (o.flags.all) { log('INFO', 'Removing all caches...'); s.db = 0; s.checks = 0; return 0; }
    if (o.flags['vuln-db']) { log('INFO', 'Removing vulnerability database...'); s.db = 0; }
    if (o.flags['checks-bundle']) { log('INFO', 'Removing check bundle...'); s.checks = 0; }
    if (o.flags['scan-cache']) log('INFO', 'Removing scan cache...');
    return 0;
  }

  var HELP = [
    'Scanner for vulnerabilities in container images, file systems, and Git repositories, as well as for configuration issues and hard-coded secrets',
    '', 'Usage:', '  trivy [global flags] command [flags] target', '  trivy [command]', '',
    'Examples:', '  # Scan a container image', '  $ trivy image python:3.4-alpine', '',
    '  # Scan a container image from a tar archive', '  $ trivy image --input ruby-3.1.tar', '',
    '  # Scan local filesystem', '  $ trivy fs .', '', '  # Run in server mode', '  $ trivy server', '',
    'Scanning Commands', '  config      Scan config files for misconfigurations', '  filesystem  Scan local filesystem',
    '  image       Scan a container image', '  kubernetes  [EXPERIMENTAL] Scan kubernetes cluster', '  repository  Scan a repository',
    '  rootfs      Scan rootfs', '  sbom        Scan SBOM for vulnerabilities and licenses', '  vm          [EXPERIMENTAL] Scan a virtual machine image', '',
    'Management Commands:', '  module      Manage modules', '  plugin      Manage plugins', '  vex         [EXPERIMENTAL] VEX utilities', '',
    'Utility Commands:', '  clean       Remove cached files', '  completion  Generate the autocompletion script for the specified shell',
    '  convert     Convert Trivy JSON report into a different format', '  help        Help about any command', '  registry    Manage registry authentication',
    '  server      Server mode', '  version     Print the version', '',
    'Flags:', '      --cache-dir string          cache directory (default "/home/student/.cache/trivy")', '  -c, --config string             config path (default "trivy.yaml")',
    '  -d, --debug                     debug mode', '  -f, --format string             version format (table,json) (default "table")',
    '      --generate-default-config   write the default config to trivy-default.yaml', '  -h, --help                      help for trivy',
    '      --insecure                  allow insecure server connections', '  -q, --quiet                     suppress progress bar and log output',
    '      --timeout duration          timeout (default 5m0s)', '  -v, --version                   show version', '',
    'Use "trivy [command] --help" for more information about a command.',
  ];

  var SUBS = { image: cmdImage, i: cmdImage, config: cmdConfig, conf: cmdConfig, fs: cmdFs, filesystem: cmdFs, k8s: cmdK8s, kubernetes: cmdK8s, sbom: cmdSbom, version: cmdVersion, clean: cmdClean };

  async function trivy(ctx) {
    var args = ctx.args.slice();
    if (!args.length || args[0] === '--help' || args[0] === '-h' || args[0] === 'help') { HELP.forEach(function (l) { ctx.out(l); }); return 0; }
    if (args[0] === '--version' || args[0] === '-v') return cmdVersion(ctx, args.slice(1));
    var sub = args.shift();
    var fn = SUBS[sub];
    if (!fn) { ctx.err('Error: unknown command "' + sub + '" for "trivy"'); ctx.err("Run 'trivy --help' for usage."); return 1; }
    if (args.indexOf('--help') >= 0 || args.indexOf('-h') >= 0) { ctx.out('Usage:\n  trivy ' + sub + ' [flags] TARGET'); ctx.out(''); ctx.out("Run 'trivy --help' for the command list."); return 0; }
    return fn(ctx, args);
  }

  KS.commands.register('trivy', trivy, {
    summary: 'Trivy security scanner: image, config, fs, k8s, sbom',
    complete: function (ctx, words) { return words.length <= 2 ? ['clean', 'config', 'fs', 'image', 'k8s', 'sbom', 'version'] : []; },
  });

  KS.trivy = { profileFor: profileFor, imageSubject: imageSubject, imageResults: imageResults, ksvFindings: ksvFindings, workloadOf: workloadOf,
    dsFindings: dsFindings, secretScan: secretScan, configScanFile: configScanFile, cyclonedx: cyclonedx };

  /* =====================================================================
   * aqua/trivy-operator Helm chart + report controller
   * ===================================================================== */

  var OPERATOR_VERSION = '0.30.0';

  function crd(group, kind, plural, shortNames, scope, columns, versions) {
    return {
      apiVersion: 'apiextensions.k8s.io/v1', kind: 'CustomResourceDefinition',
      metadata: { name: plural + '.' + group, labels: { 'app.kubernetes.io/managed-by': 'Helm' }, annotations: { 'controller-gen.kubebuilder.io/version': 'v0.17.3' } },
      spec: {
        group: group, scope: scope || 'Namespaced',
        names: { kind: kind, listKind: kind + 'List', plural: plural, singular: kind.toLowerCase(), shortNames: shortNames, categories: [] },
        versions: (versions || ['v1alpha1']).map(function (v, i) {
          return { name: v, served: true, storage: i === 0, schema: { openAPIV3Schema: { type: 'object', 'x-kubernetes-preserve-unknown-fields': true } },
            additionalPrinterColumns: columns, subresources: {} };
        }),
      },
    };
  }

  function sevCols(prefix) {
    return [['Critical', 'criticalCount'], ['High', 'highCount'], ['Medium', 'mediumCount'], ['Low', 'lowCount']].map(function (c) {
      return { name: c[0], type: 'integer', jsonPath: prefix + c[1], priority: 1, description: 'The number of ' + c[0].toLowerCase() + ' issues' };
    });
  }

  function operatorCRDs() {
    var age = { name: 'Age', type: 'date', jsonPath: '.metadata.creationTimestamp', description: 'The age of the report' };
    var scanner = { name: 'Scanner', type: 'string', jsonPath: '.report.scanner.name', description: 'The name of the config audit scanner' };
    return [
      crd('aquasecurity.github.io', 'VulnerabilityReport', 'vulnerabilityreports', ['vuln', 'vulns'], 'Namespaced', [
        { name: 'Repository', type: 'string', jsonPath: '.report.artifact.repository', description: 'The name of image repository' },
        { name: 'Tag', type: 'string', jsonPath: '.report.artifact.tag', description: 'The name of image tag' },
        { name: 'Scanner', type: 'string', jsonPath: '.report.scanner.name', description: 'The name of the vulnerability scanner' }, age,
      ].concat(sevCols('.report.summary.')).concat([{ name: 'Unknown', type: 'integer', jsonPath: '.report.summary.unknownCount', priority: 1 }])),
      crd('aquasecurity.github.io', 'ConfigAuditReport', 'configauditreports', ['configaudit', 'configaudits'], 'Namespaced', [scanner, age].concat(sevCols('.report.summary.'))),
      crd('aquasecurity.github.io', 'ExposedSecretReport', 'exposedsecretreports', ['exposedsecret', 'exposedsecrets'], 'Namespaced', [
        { name: 'Repository', type: 'string', jsonPath: '.report.artifact.repository' }, { name: 'Tag', type: 'string', jsonPath: '.report.artifact.tag' }, scanner, age].concat(sevCols('.report.summary.'))),
      crd('aquasecurity.github.io', 'RbacAssessmentReport', 'rbacassessmentreports', ['rbacassessment', 'rbacassessments'], 'Namespaced', [scanner, age].concat(sevCols('.report.summary.'))),
      crd('aquasecurity.github.io', 'ClusterRbacAssessmentReport', 'clusterrbacassessmentreports', ['clusterrbacassessmentreport'], 'Cluster', [scanner, age].concat(sevCols('.report.summary.'))),
      crd('aquasecurity.github.io', 'InfraAssessmentReport', 'infraassessmentreports', ['infraassessment', 'infraassessments'], 'Namespaced', [scanner, age].concat(sevCols('.report.summary.'))),
      crd('aquasecurity.github.io', 'ClusterComplianceReport', 'clustercompliancereports', ['compliance'], 'Cluster', [age]),
      crd('aquasecurity.github.io', 'SbomReport', 'sbomreports', ['sbom', 'sboms'], 'Namespaced', [
        { name: 'Repository', type: 'string', jsonPath: '.report.artifact.repository' }, { name: 'Tag', type: 'string', jsonPath: '.report.artifact.tag' }, scanner, age,
        { name: 'Components', type: 'integer', jsonPath: '.report.summary.componentsCount', priority: 1 }]),
    ];
  }

  function operatorObjects(values, release) {
    var ns = release.namespace, name = 'trivy-operator';
    var labels = { 'app.kubernetes.io/name': 'trivy-operator', 'app.kubernetes.io/instance': release.name, 'app.kubernetes.io/version': OPERATOR_VERSION, 'app.kubernetes.io/managed-by': 'Helm', 'helm.sh/chart': 'trivy-operator-0.32.0' };
    var sel = { 'app.kubernetes.io/name': 'trivy-operator', 'app.kubernetes.io/instance': release.name };
    var trivyVals = (values && values.trivy) || {};
    var ignoreUnfixed = String(trivyVals.ignoreUnfixed === undefined ? false : trivyVals.ignoreUnfixed);
    return [
      { apiVersion: 'v1', kind: 'ServiceAccount', metadata: { name: name, namespace: ns, labels: labels } },
      { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'trivy-operator', namespace: ns, labels: labels },
        data: { 'scanJob.podTemplateContainerSecurityContext': '{"allowPrivilegeEscalation":false,"capabilities":{"drop":["ALL"]},"privileged":false,"readOnlyRootFilesystem":true}',
          'vulnerabilityReports.scanner': 'Trivy', 'configAuditReports.scanner': 'Trivy', 'report.recordFailedChecksOnly': 'true', 'compliance.failEntriesLimit': '10' } },
      { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'trivy-operator-trivy-config', namespace: ns, labels: labels },
        data: { 'trivy.repository': 'mirror.gcr.io/aquasec/trivy', 'trivy.tag': VERSION, 'trivy.severity': String(trivyVals.severity || 'UNKNOWN,LOW,MEDIUM,HIGH,CRITICAL'),
          'trivy.ignoreUnfixed': ignoreUnfixed, 'trivy.mode': 'Standalone', 'trivy.timeout': '5m0s', 'trivy.dbRepository': 'mirror.gcr.io/aquasec/trivy-db', 'trivy.javaDbRepository': 'mirror.gcr.io/aquasec/trivy-java-db' } },
      { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'trivy-operator-config', namespace: ns, labels: labels },
        data: { OPERATOR_LOG_DEV_MODE: 'false', OPERATOR_SCAN_JOB_TTL: '', OPERATOR_SCAN_JOB_TIMEOUT: '5m', OPERATOR_CONCURRENT_SCAN_JOBS_LIMIT: '10', OPERATOR_VULNERABILITY_SCANNER_ENABLED: 'true', OPERATOR_CONFIG_AUDIT_SCANNER_ENABLED: 'true', OPERATOR_RBAC_ASSESSMENT_SCANNER_ENABLED: 'true' } },
      { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRole', metadata: { name: 'trivy-operator', labels: labels },
        rules: [{ apiGroups: [''], resources: ['pods', 'nodes', 'namespaces', 'configmaps', 'secrets', 'serviceaccounts', 'services'], verbs: ['get', 'list', 'watch'] },
          { apiGroups: ['apps'], resources: ['deployments', 'replicasets', 'statefulsets', 'daemonsets'], verbs: ['get', 'list', 'watch'] },
          { apiGroups: ['batch'], resources: ['jobs', 'cronjobs'], verbs: ['get', 'list', 'watch', 'create', 'delete'] },
          { apiGroups: ['aquasecurity.github.io'], resources: ['*'], verbs: ['get', 'list', 'watch', 'create', 'update', 'patch', 'delete'] }] },
      { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRoleBinding', metadata: { name: 'trivy-operator', labels: labels },
        roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'ClusterRole', name: 'trivy-operator' }, subjects: [{ kind: 'ServiceAccount', name: name, namespace: ns }] },
      { apiVersion: 'v1', kind: 'Service', metadata: { name: name, namespace: ns, labels: labels },
        spec: { type: 'ClusterIP', selector: sel, ports: [{ name: 'metrics', port: 80, targetPort: 'metrics', protocol: 'TCP' }] } },
      { apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: name, namespace: ns, labels: labels },
        spec: { replicas: 1, strategy: { type: 'Recreate' }, selector: { matchLabels: sel },
          template: { metadata: { labels: sel }, spec: { serviceAccountName: name, automountServiceAccountToken: true,
            containers: [{ name: 'trivy-operator', image: 'mirror.gcr.io/aquasec/trivy-operator:' + OPERATOR_VERSION, imagePullPolicy: 'IfNotPresent',
              env: [{ name: 'OPERATOR_NAMESPACE', value: ns }, { name: 'OPERATOR_TARGET_NAMESPACES', value: '' }, { name: 'OPERATOR_SERVICE_ACCOUNT', value: name }],
              ports: [{ name: 'metrics', containerPort: 8080 }, { name: 'probes', containerPort: 9090 }],
              readinessProbe: { httpGet: { path: '/readyz/', port: 'probes' }, initialDelaySeconds: 5, periodSeconds: 10 },
              livenessProbe: { httpGet: { path: '/healthz/', port: 'probes' }, initialDelaySeconds: 5, periodSeconds: 10 },
              securityContext: { privileged: false, readOnlyRootFilesystem: true, allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } } }],
            securityContext: {} } } } },
    ];
  }

  KS.images.register('mirror.gcr.io/aquasec/trivy-operator', {
    aliases: ['aquasec/trivy-operator', 'ghcr.io/aquasecurity/trivy-operator', 'docker.io/aquasec/trivy-operator'],
    tags: [OPERATOR_VERSION, 'latest'], sizeBytes: 61200000, user: { uid: 10000, gid: 10000, name: '10000' }, shells: [], tools: [],
    entrypoint: ['trivy-operator'], behavior: 'server', memoryMi: 60,
    program: function (argv, rt) {
      var t = rt.now ? rt.now() : T.BASE_TIME;
      var ts = U.isoTime(t);
      return KS.images.makeServer({
        ports: [8080, 9090], memoryMi: 60, cpuMilli: 5, readyAfterMs: 1500,
        startLogs: [
          '{"level":"info","ts":"' + ts + '","logger":"main","msg":"Starting operator","buildInfo":{"Version":"' + OPERATOR_VERSION + '","Commit":"8e1d2f4","Date":"2025-09-30T09:12:45Z","Executable":""}}',
          '{"level":"info","ts":"' + ts + '","logger":"operator","msg":"Resolved install mode","install mode":"AllNamespaces","operator namespace":"trivy-system","target namespaces":[],"exclude namespaces":"","target workloads":["pod","replicaset","replicationcontroller","statefulset","daemonset","cronjob","job"]}',
          '{"level":"info","ts":"' + ts + '","logger":"operator","msg":"Watching all namespaces"}',
          '{"level":"info","ts":"' + ts + '","msg":"Starting EventSource","controller":"pod","controllerGroup":"","controllerKind":"Pod","source":"kind source: *v1.Pod"}',
          '{"level":"info","ts":"' + ts + '","msg":"Starting workers","controller":"replicaset","controllerGroup":"apps","controllerKind":"ReplicaSet","worker count":1}',
        ],
        http: function () { return { status: 200, headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: 'ok' }; },
      });
    },
  });

  KS.charts.register('aqua/trivy-operator', {
    repo: 'aqua', repoUrl: 'https://aquasecurity.github.io/helm-charts/', name: 'trivy-operator',
    versions: ['0.32.0', '0.31.0'], appVersion: OPERATOR_VERSION, description: 'Keeps security report resources updated',
    values: [
      'targetNamespaces: ""', 'excludeNamespaces: ""', 'targetWorkloads: "pod,replicaset,replicationcontroller,statefulset,daemonset,cronjob,job"',
      'image:', '  registry: mirror.gcr.io', '  repository: aquasec/trivy-operator', '  tag: ""', 'operator:', '  replicas: 1',
      '  vulnerabilityScannerEnabled: true', '  configAuditScannerEnabled: true', '  rbacAssessmentScannerEnabled: true', '  scanJobsConcurrentLimit: 10',
      'trivy:', '  ignoreUnfixed: false', '  severity: UNKNOWN,LOW,MEDIUM,HIGH,CRITICAL', '  mode: Standalone', '  timeout: "5m0s"', '',
    ].join('\n'),
    crds: function () { return operatorCRDs(); },
    render: function (values, release) { return operatorObjects(values || {}, release); },
    notes: function (values, release) {
      return 'You have installed Trivy Operator in the ' + release.namespace + ' namespace.\nIt is configured to discover Kubernetes workloads and resources in\nall namespace(s).\n\nInspect created VulnerabilityReports by:\n\n    kubectl get vulnerabilityreports --all-namespaces -o wide\n\nInspect created ConfigAuditReports by:\n\n    kubectl get configauditreports --all-namespaces -o wide\n\nInspect the work log of trivy-operator by:\n\n    kubectl logs -n ' + release.namespace + ' deployment/trivy-operator\n';
    },
    waitMs: 5000,
  });

  function operatorReady(cluster) {
    var deps = cluster.all('Deployment', null, 'app.kubernetes.io/name=trivy-operator');
    var dep = deps.filter(function (d) { return (d.status || {}).readyReplicas >= 1; })[0];
    if (!dep) return null;
    var cm = cluster.find('ConfigMap', dep.metadata.namespace, 'trivy-operator-trivy-config');
    return { ns: dep.metadata.namespace, ignoreUnfixed: !!(cm && cm.data && cm.data['trivy.ignoreUnfixed'] === 'true') };
  }

  function reportTargets(cluster) {
    var out = [];
    [['ReplicaSet', 'apps/v1'], ['StatefulSet', 'apps/v1'], ['DaemonSet', 'apps/v1'], ['CronJob', 'batch/v1'], ['Job', 'batch/v1'], ['Pod', 'v1']].forEach(function (k) {
      cluster.all(k[0], null).forEach(function (o) {
        var refs = (o.metadata.ownerReferences || []).filter(function (r) { return r.controller; });
        if (k[0] === 'Pod' && refs.length) return;
        if (k[0] === 'Job' && refs.some(function (r) { return r.kind === 'CronJob'; })) return;
        if (k[0] === 'ReplicaSet' && !((o.spec || {}).replicas > 0)) return;
        out.push({ obj: o, apiVersion: k[1] });
      });
    });
    return out;
  }

  function reportName(kind, name, suffix) {
    var n = kind.toLowerCase() + '-' + name + (suffix ? '-' + suffix : '');
    return n.length > 63 ? n.slice(0, 52) + '-' + U.hexDigest(n, 10) : n;
  }

  function reportMeta(t, ns, kind, name, owner, apiVersion, extraLabels) {
    return {
      namespace: ns, name: name,
      labels: Object.assign({ 'resource-spec-hash': U.hexDigest(JSON.stringify(owner.spec || {}), 10), 'trivy-operator.resource.kind': kind,
        'trivy-operator.resource.name': owner.metadata.name, 'trivy-operator.resource.namespace': ns }, extraLabels || {}),
      ownerReferences: [{ apiVersion: apiVersion, kind: kind, name: owner.metadata.name, uid: owner.metadata.uid, controller: true, blockOwnerDeletion: false }],
    };
  }

  function makeVulnReport(ctxLike, cluster, tgt, c, ignoreUnfixed) {
    var o = tgt.obj, ns = o.metadata.namespace;
    var subject = imageSubject(ctxLike, c.image);
    if (subject.error) return null;
    var results = imageResults(subject, { ignoreUnfixed: ignoreUnfixed });
    var vulns = [];
    results.forEach(function (r) { (r.Vulnerabilities || []).forEach(function (v) { vulns.push(v); }); });
    var counts = sevCounts(vulns);
    var p = KS.images.parseRef(c.image);
    var resolved = KS.images.resolve(c.image);
    var stampNow = U.isoTime(cluster.now());
    return {
      apiVersion: 'aquasecurity.github.io/v1alpha1', kind: 'VulnerabilityReport',
      metadata: reportMeta(cluster.now(), ns, o.kind, reportName(o.kind, o.metadata.name, c.name), o, tgt.apiVersion, { 'trivy-operator.container.name': c.name }),
      report: {
        artifact: { repository: p.host === 'docker.io' ? p.path : p.path, tag: p.tag || 'latest', digest: resolved && !resolved.error ? 'sha256:' + resolved.digest : '' },
        os: subject.profile.os ? Object.assign({ family: subject.profile.os.family, name: subject.profile.os.name }, subject.profile.eosl ? { eosl: true } : {}) : {},
        registry: { server: p.host === 'docker.io' ? 'index.docker.io' : p.host },
        scanner: { name: 'Trivy', vendor: 'Aqua Security', version: VERSION },
        summary: { criticalCount: counts.CRITICAL, highCount: counts.HIGH, mediumCount: counts.MEDIUM, lowCount: counts.LOW, unknownCount: counts.UNKNOWN, noneCount: 0 },
        updateTimestamp: stampNow,
        vulnerabilities: vulns.map(function (v) {
          return { vulnerabilityID: v.VulnerabilityID, resource: v.PkgName, installedVersion: v.InstalledVersion, fixedVersion: v.FixedVersion || '', publishedDate: v.PublishedDate || '',
            severity: v.Severity, title: v.Title, primaryLink: v.PrimaryURL, score: v.CVSS ? v.CVSS.nvd.V3Score : undefined, target: '', links: [] };
        }),
      },
    };
  }

  function makeAuditReport(cluster, tgt) {
    var o = tgt.obj;
    var res = ksvFindings(o);
    var counts = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0 };
    var checks = [], byId = {};
    res.findings.forEach(function (f) {
      counts[f.chk.sev] += 1;
      if (!byId[f.chk.id + f.chk.scope]) {
        byId[f.chk.id + f.chk.scope] = { checkID: f.chk.id, title: f.chk.title, severity: f.chk.sev, category: 'Kubernetes Security Check', description: f.chk.desc, messages: [], success: false };
        checks.push(byId[f.chk.id + f.chk.scope]);
      }
      byId[f.chk.id + f.chk.scope].messages.push(f.message);
    });
    return {
      apiVersion: 'aquasecurity.github.io/v1alpha1', kind: 'ConfigAuditReport',
      metadata: reportMeta(cluster.now(), o.metadata.namespace, o.kind, reportName(o.kind, o.metadata.name), o, tgt.apiVersion, { 'plugin-config-hash': '659b7b9c46' }),
      report: { scanner: { name: 'Trivy', vendor: 'Aqua Security', version: OPERATOR_VERSION }, summary: { criticalCount: counts.CRITICAL, highCount: counts.HIGH, mediumCount: counts.MEDIUM, lowCount: counts.LOW },
        updateTimestamp: U.isoTime(cluster.now()), checks: checks },
    };
  }

  KS.clusterHooks.push(function (cluster) {
    var acc = 0, firstSeen = Object.create(null);
    var fakeCtx = { cluster: cluster, world: null };
    cluster.addController('trivy-operator', function (c, dt) {
      acc += dt || 100;
      if (acc < 2000) return;
      acc = 0;
      if (!c.kinds || !c.kinds.resolve || !c.kinds.resolve('vulnerabilityreports')) return;
      var op = operatorReady(c);
      if (!op) return;
      var now = c.now();
      reportTargets(c).forEach(function (tgt) {
        var o = tgt.obj, key = o.kind + '/' + o.metadata.namespace + '/' + o.metadata.name + '/' + o.metadata.uid;
        if (!firstSeen[key]) { firstSeen[key] = now; return; }
        if (now - firstSeen[key] < 6000) return;
        var w = workloadOf(o);
        if (!w) return;
        w.containers.forEach(function (ct) {
          var nm = reportName(o.kind, o.metadata.name, ct.name);
          if (c.find('VulnerabilityReport', o.metadata.namespace, nm)) return;
          var rep = makeVulnReport(fakeCtx, c, tgt, ct, op.ignoreUnfixed);
          if (rep) c.create(rep);
        });
        var an = reportName(o.kind, o.metadata.name);
        if (!c.find('ConfigAuditReport', o.metadata.namespace, an)) c.create(makeAuditReport(c, tgt));
      });
    });
  });
})();

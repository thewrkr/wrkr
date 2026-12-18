//! Supply chain: licences and the `.wrkr.yml` licence policy, package names
//! that look like a typo of a popular package, whether the vulnerable function
//! of an advisory is called, and SBOM export (CycloneDX 1.5 and SPDX 2.3 JSON).
//!
//! Licences come from what is on disk first (package-lock.json `license`
//! fields, installed package.json files), then from deps.dev (cached, skipped
//! with `--offline`). Tests point `WRKR_DEPSDEV_DIR` at canned answers.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use rayon::prelude::*;
use regex::Regex;
use serde_json::{json, Value};

use crate::deps::Dep;

// ---------------------------------------------------------------------------
// Package URLs

/// Package URL (purl) for a dependency.
pub fn purl(d: &Dep) -> String {
    let enc = |s: &str| s.replace('%', "%25").replace('@', "%40").replace(' ', "%20");
    let v = enc(&d.version);
    match d.ecosystem.as_str() {
        "npm" => match d.name.strip_prefix('@').and_then(|n| n.split_once('/')) {
            Some((scope, n)) => format!("pkg:npm/%40{}/{}@{v}", enc(scope), enc(n)),
            None => format!("pkg:npm/{}@{v}", enc(&d.name)),
        },
        "PyPI" => format!("pkg:pypi/{}@{v}", pypi_norm(&d.name)),
        "crates.io" => format!("pkg:cargo/{}@{v}", enc(&d.name)),
        "NuGet" => format!("pkg:nuget/{}@{v}", enc(&d.name)),
        "Maven" => match d.name.split_once(':') {
            Some((g, a)) => format!("pkg:maven/{}/{}@{v}", enc(g), enc(a)),
            None => format!("pkg:maven/{}@{v}", enc(&d.name)),
        },
        "Go" => format!("pkg:golang/{}@{v}", d.name.split('/').map(enc).collect::<Vec<_>>().join("/")),
        "RubyGems" => format!("pkg:gem/{}@{v}", enc(&d.name)),
        "Packagist" => format!("pkg:composer/{}@{v}", d.name.split('/').map(enc).collect::<Vec<_>>().join("/")),
        other => format!("pkg:generic/{}@{v}?ecosystem={}", enc(&d.name), enc(other)),
    }
}

fn pypi_norm(n: &str) -> String {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"[-_.]+").unwrap()).replace_all(&n.to_ascii_lowercase(), "-").to_string()
}

fn key(d: &Dep) -> String {
    format!("{}/{}@{}", d.ecosystem, d.name, d.version)
}

// ---------------------------------------------------------------------------
// Licences

/// One licence expression per dependency (same order as `deps`), or None when unknown.
pub fn licenses(root: &Path, files: &[PathBuf], deps: &[Dep], offline: bool) -> Vec<Option<String>> {
    let mut known: HashMap<String, String> = HashMap::new();
    // package-lock.json: packages["node_modules/x"].license
    for p in files.iter().filter(|p| matches!(p.file_name().and_then(|n| n.to_str()), Some("package-lock.json" | "npm-shrinkwrap.json"))) {
        let Ok(v) = std::fs::read_to_string(p).map(|t| serde_json::from_str::<Value>(&t).unwrap_or(Value::Null)) else { continue };
        if let Some(pk) = v.get("packages").and_then(|x| x.as_object()) {
            for (path, info) in pk {
                let Some(name) = path.rsplit("node_modules/").next().filter(|_| path.contains("node_modules/")) else { continue };
                let (Some(ver), Some(lic)) = (info.get("version").and_then(|x| x.as_str()), license_field(info.get("license"))) else { continue };
                known.insert(format!("npm/{name}@{ver}"), lic);
            }
        }
    }
    let fixture = std::env::var_os("WRKR_DEPSDEV_DIR").map(PathBuf::from);
    let canned: HashMap<String, String> = fixture
        .as_ref()
        .and_then(|d| std::fs::read_to_string(d.join("licenses.json")).ok())
        .and_then(|t| serde_json::from_str::<HashMap<String, String>>(&t).ok())
        .unwrap_or_default();
    let local: Vec<Option<String>> = deps
        .iter()
        .map(|d| {
            if let Some(l) = known.get(&key(d)) {
                return Some(l.clone());
            }
            if d.ecosystem == "npm" {
                // installed copy next to the manifest
                let dir = root.join(Path::new(&d.manifest).parent().unwrap_or(Path::new(""))).join("node_modules").join(&d.name).join("package.json");
                if let Ok(t) = std::fs::read_to_string(dir) {
                    if let Ok(v) = serde_json::from_str::<Value>(&t) {
                        if v.get("version").and_then(|x| x.as_str()) == Some(d.version.as_str()) {
                            return license_field(v.get("license").or(v.get("licenses")));
                        }
                    }
                }
            }
            canned.get(&key(d)).cloned()
        })
        .collect();
    if offline || fixture.is_some() {
        return local;
    }
    let cache = crate::deps::cache_root().join("depsdev");
    let _ = std::fs::create_dir_all(&cache);
    crate::install_crypto();
    let Some(c) = reqwest::blocking::Client::builder().timeout(std::time::Duration::from_secs(20)).user_agent("wrkr-security").build().ok() else { return local };
    deps.par_iter()
        .zip(local.into_par_iter())
        .enumerate()
        .map(|(i, (d, l))| if l.is_some() || i >= 3000 { l } else { depsdev_license(&c, &cache, d) })
        .collect()
}

fn license_field(v: Option<&Value>) -> Option<String> {
    match v? {
        Value::String(s) if !s.trim().is_empty() && s != "UNLICENSED" && !s.starts_with("SEE LICENSE") => Some(s.trim().to_string()),
        Value::Object(o) => o.get("type").and_then(|t| t.as_str()).map(String::from),
        Value::Array(a) => {
            let parts: Vec<String> = a.iter().filter_map(|x| license_field(Some(x))).collect();
            if parts.is_empty() { None } else { Some(parts.join(" OR ")) }
        }
        _ => None,
    }
}

fn depsdev_license(c: &reqwest::blocking::Client, cache: &Path, d: &Dep) -> Option<String> {
    let sys = match d.ecosystem.as_str() {
        "npm" => "npm",
        "PyPI" => "pypi",
        "crates.io" => "cargo",
        "NuGet" => "nuget",
        "Maven" => "maven",
        "Go" => "go",
        _ => return None,
    };
    let cp = cache.join(format!("{}.json", key(d).replace(['/', '\\', ':', '@', '*', '?', '<', '>', '|', '"'], "_")));
    let fresh = std::fs::metadata(&cp).ok().and_then(|m| m.modified().ok()).is_some_and(|t| t.elapsed().is_ok_and(|e| e.as_secs() < 7 * 86400));
    let v: Value = if fresh {
        serde_json::from_str(&std::fs::read_to_string(&cp).ok()?).ok()?
    } else {
        let mut url = reqwest::Url::parse("https://api.deps.dev/v3/systems/").ok()?;
        url.path_segments_mut().ok()?.pop_if_empty().push(sys).push("packages").push(&d.name).push("versions").push(&d.version);
        let v: Value = c.get(url).send().ok()?.error_for_status().ok()?.json().ok()?;
        let _ = std::fs::write(&cp, v.to_string());
        v
    };
    let ls: Vec<String> = v.get("licenses")?.as_array()?.iter().filter_map(|x| x.as_str()).filter(|s| *s != "non-standard").map(String::from).collect();
    match ls.len() {
        0 => None,
        1 => Some(ls[0].clone()),
        _ => Some(ls.join(" AND ")),
    }
}

#[derive(Debug, Clone, Default)]
pub struct LicensePolicy {
    pub deny: Vec<String>,
    pub warn: Vec<String>,
    /// Also judge dev-only dependencies (they are not shipped, so off by default).
    pub include_dev: bool,
}

impl LicensePolicy {
    pub fn is_empty(&self) -> bool {
        self.deny.is_empty() && self.warn.is_empty()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Verdict {
    Deny(String),
    Warn(String),
}

fn lic_match(pat: &str, id: &str) -> bool {
    let (p, i) = (pat.to_ascii_lowercase(), id.to_ascii_lowercase());
    match p.strip_suffix('*') {
        Some(prefix) => i.starts_with(prefix),
        None => p == i || i.strip_suffix("-only") == Some(&p) || i.strip_suffix("-or-later") == Some(&p) || i.strip_suffix('+') == Some(&p),
    }
}

/// Judge an SPDX expression: with OR you may pick any alternative, so it is
/// denied only when every alternative is; with AND every licence applies.
pub fn judge(expr: &str, policy: &LicensePolicy) -> Option<Verdict> {
    let e = expr.trim().trim_start_matches('(').trim_end_matches(')');
    let alts: Vec<&str> = e.split(" OR ").map(|s| s.trim().trim_start_matches('(').trim_end_matches(')')).collect();
    let rank = |alt: &str| -> (u8, String) {
        let ids: Vec<&str> = alt.split(" AND ").map(|s| s.split(" WITH ").next().unwrap_or(s).trim().trim_matches(|c| c == '(' || c == ')')).collect();
        if let Some(id) = ids.iter().find(|id| policy.deny.iter().any(|p| lic_match(p, id))) {
            return (2, id.to_string());
        }
        if let Some(id) = ids.iter().find(|id| policy.warn.iter().any(|p| lic_match(p, id))) {
            return (1, id.to_string());
        }
        (0, String::new())
    };
    let best = alts.iter().map(|a| rank(a)).min_by_key(|r| r.0)?;
    match best.0 {
        2 => Some(Verdict::Deny(best.1)),
        1 => Some(Verdict::Warn(best.1)),
        _ => None,
    }
}

// ---------------------------------------------------------------------------
// Typosquats

static NPM_POPULAR: &[&str] = &[
    "lodash", "react", "react-dom", "express", "chalk", "commander", "axios", "moment", "debug", "request", "async", "uuid", "fs-extra",
    "bluebird", "underscore", "vue", "prop-types", "classnames", "yargs", "webpack", "typescript", "jquery", "body-parser", "dotenv", "glob",
    "mkdirp", "minimist", "rimraf", "semver", "colors", "color", "inquirer", "core-js", "tslib", "rxjs", "eslint", "prettier", "jest", "mocha",
    "chai", "sinon", "socket.io", "socket.io-client", "redux", "react-redux", "react-router", "react-router-dom", "next", "nuxt", "svelte",
    "preact", "jsonwebtoken", "bcrypt", "bcryptjs", "mongoose", "mongodb", "mysql", "mysql2", "sequelize", "knex", "redis", "ioredis",
    "nodemailer", "passport", "cors", "helmet", "morgan", "cookie-parser", "multer", "cheerio", "puppeteer", "node-fetch", "cross-env",
    "concurrently", "nodemon", "babel-loader", "css-loader", "style-loader", "sass", "postcss", "autoprefixer", "tailwindcss", "vite",
    "rollup", "esbuild", "parcel", "gulp", "grunt", "browserify", "handlebars", "mustache", "marked", "highlight.js", "dayjs", "date-fns",
    "luxon", "validator", "ajv", "query-string", "path-to-regexp", "graphql", "apollo-server", "lru-cache", "inherits", "safe-buffer",
    "readable-stream", "safer-buffer", "through", "through2", "gaxios", "enquirer", "event-stream", "form-data", "mime-types", "iconv-lite", "string-width", "strip-ansi", "ansi-styles",
    "supports-color", "escape-string-regexp", "chokidar", "boxen", "figlet", "shelljs", "execa", "cross-spawn", "js-yaml", "xml2js",
    "fast-xml-parser", "sharp", "canvas", "electron", "crypto-js", "node-forge", "elliptic", "bignumber.js", "decimal.js", "ethers", "web3",
    "coffee-script", "coffeescript", "angular", "backbone", "ember-source", "immutable", "ramda", "zustand", "mobx", "formik", "styled-components",
    "@angular/core", "nanoid", "openai", "stripe", "twilio", "firebase", "aws-sdk", "googleapis", "discord.js", "telegraf", "playwright",
    "cypress", "karma", "jasmine", "webpack-cli", "webpack-dev-server", "html-webpack-plugin", "nodemailer", "winston", "pino", "bunyan",
    "superagent", "got", "ky", "isomorphic-fetch", "whatwg-fetch", "qrcode", "yauzl", "archiver", "tar", "adm-zip", "jszip", "xlsx", "pdfkit",
];

static PYPI_POPULAR: &[&str] = &[
    "requests", "numpy", "pandas", "django", "flask", "boto3", "botocore", "urllib3", "setuptools", "six", "python-dateutil", "pyyaml",
    "certifi", "idna", "charset-normalizer", "cryptography", "jinja2", "markupsafe", "click", "attrs", "packaging", "pytz", "pytest",
    "scipy", "matplotlib", "pillow", "sqlalchemy", "psycopg2", "psycopg2-binary", "pydantic", "fastapi", "uvicorn", "gunicorn", "celery",
    "redis", "beautifulsoup4", "selenium", "scrapy", "tensorflow", "torch", "keras", "scikit-learn", "opencv-python", "transformers",
    "openai", "anthropic", "aiohttp", "httpx", "colorama", "typer", "docopt", "jsonschema", "simplejson", "ujson", "orjson", "protobuf",
    "grpcio", "google-api-python-client", "oauthlib", "requests-oauthlib", "pyjwt", "paramiko", "fabric", "ansible", "pexpect", "psutil",
    "virtualenv", "pipenv", "poetry", "black", "flake8", "pylint", "isort", "coverage", "werkzeug", "itsdangerous", "gevent",
    "eventlet", "twisted", "tornado", "pymongo", "mysqlclient", "pymysql", "docker", "kubernetes", "awscli", "s3transfer",
    "azure-storage-blob", "google-cloud-storage", "nltk", "spacy", "gensim", "sympy", "networkx", "seaborn", "plotly", "bokeh", "streamlit",
    "openpyxl", "xlsxwriter", "python-dotenv", "pycryptodome", "pycrypto", "bcrypt", "passlib", "marshmallow", "arrow", "pendulum", "babel",
    "markdown", "pygments", "sphinx", "docutils", "toml", "tomli", "pyparsing", "chardet", "asn1crypto", "cffi", "pycparser", "wrapt",
    "decorator", "future", "jmespath", "pyasn1", "cachetools", "google-auth", "websocket-client", "websockets", "pyopenssl", "pysocks",
    "termcolor", "tabulate", "prettytable", "pyserial", "discord-py", "python-telegram-bot", "tweepy", "lxml", "tqdm", "rich", "mock",
    "nose", "tox", "mypy", "wheel", "pip", "dnspython", "ipython", "jupyter", "notebook", "xgboost", "lightgbm", "huggingface-hub",
];

static CRATES_POPULAR: &[&str] = &[
    "serde", "serde_json", "tokio", "rand", "regex", "clap", "anyhow", "thiserror", "reqwest", "hyper", "futures", "chrono", "log",
    "env_logger", "tracing", "lazy_static", "once_cell", "itertools", "rayon", "bytes", "base64", "uuid", "sha2", "ring", "rustls", "openssl",
    "actix-web", "axum", "diesel", "sqlx", "tonic", "prost", "syn", "quote", "proc-macro2", "libc", "bitflags", "crossbeam", "parking_lot",
];

fn popular(eco: &str) -> &'static [&'static str] {
    match eco {
        "npm" => NPM_POPULAR,
        "PyPI" => PYPI_POPULAR,
        "crates.io" => CRATES_POPULAR,
        _ => &[],
    }
}

/// Optimal string alignment distance (Levenshtein plus adjacent swaps).
fn osa(a: &str, b: &str) -> usize {
    let a: Vec<char> = a.chars().collect();
    let b: Vec<char> = b.chars().collect();
    let (n, m) = (a.len(), b.len());
    let mut d = vec![vec![0usize; m + 1]; n + 1];
    for (i, row) in d.iter_mut().enumerate() {
        row[0] = i;
    }
    for j in 0..=m {
        d[0][j] = j;
    }
    for i in 1..=n {
        for j in 1..=m {
            let cost = usize::from(a[i - 1] != b[j - 1]);
            d[i][j] = (d[i - 1][j] + 1).min(d[i][j - 1] + 1).min(d[i - 1][j - 1] + cost);
            if i > 1 && j > 1 && a[i - 1] == b[j - 2] && a[i - 2] == b[j - 1] {
                d[i][j] = d[i][j].min(d[i - 2][j - 2] + 1);
            }
        }
    }
    d[n][m]
}

/// The popular package this name looks like a typo of, if any.
pub fn typosquat(eco: &str, name: &str) -> Option<&'static str> {
    let list = popular(eco);
    if list.is_empty() {
        return None;
    }
    let norm = |s: &str| if eco == "PyPI" { pypi_norm(s) } else { s.to_ascii_lowercase() };
    let n = norm(name);
    if list.iter().any(|p| norm(p) == n) {
        return None;
    }
    let bare = |s: &str| s.chars().filter(|c| !matches!(c, '-' | '_' | '.')).collect::<String>();
    for p in list {
        let pn = norm(p);
        if pn.starts_with('@') || n.starts_with('@') {
            continue;
        }
        // same letters, different separators: crossenv vs cross-env
        if bare(&n) == bare(&pn) && eco == "npm" {
            return Some(p);
        }
        // one edit away, for names long enough that this is unlikely by chance
        if pn.chars().count() >= 5 && n.chars().count() >= 5 && osa(&n, &pn) == 1 {
            return Some(p);
        }
        // popular name with a lure suffix or prefix: lodash-js, python-requests
        let lures: &[&str] = if eco == "PyPI" { &["python-", "py-", "-python"] } else { &["-js", ".js", "js"] };
        if pn.chars().count() >= 5 && lures.iter().any(|l| n == format!("{pn}{l}") || n == format!("{l}{pn}")) {
            return Some(p);
        }
    }
    None
}

// ---------------------------------------------------------------------------
// Function-level reachability

/// Names of the vulnerable functions an advisory gives. `structured` is true when
/// they come from OSV fields (ecosystem_specific imports/symbols, affected_functions),
/// false when read from the advisory's text (`_.template`, `merge()`).
pub fn advisory_symbols(v: &Value, pkg: &str) -> (Vec<String>, bool) {
    let mut out: Vec<String> = Vec::new();
    fn push(out: &mut Vec<String>, s: &str) {
        let s = s.trim().trim_end_matches("()").to_string();
        if !s.is_empty() && !out.contains(&s) {
            out.push(s);
        }
    }
    if let Some(aff) = v.get("affected").and_then(|a| a.as_array()) {
        for a in aff {
            let es = a.get("ecosystem_specific");
            for imp in es.and_then(|e| e.get("imports")).and_then(|x| x.as_array()).into_iter().flatten() {
                for s in imp.get("symbols").and_then(|x| x.as_array()).into_iter().flatten() {
                    if let Some(s) = s.as_str() {
                        push(&mut out, s);
                    }
                }
            }
            for key in ["affected_functions", "functions", "vulnerable_functions"] {
                for s in es.and_then(|e| e.get(key)).or_else(|| a.get("database_specific").and_then(|d| d.get(key))).and_then(|x| x.as_array()).into_iter().flatten() {
                    if let Some(s) = s.as_str() {
                        push(&mut out, s);
                    }
                }
            }
        }
    }
    if !out.is_empty() {
        return (out, true);
    }
    static CODE: OnceLock<Regex> = OnceLock::new();
    static CALL: OnceLock<Regex> = OnceLock::new();
    let code = CODE.get_or_init(|| Regex::new(r"`([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)(?:\(\))?`").unwrap());
    let call = CALL.get_or_init(|| Regex::new(r"\b([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\(\)").unwrap());
    let text = format!("{} {}", v.get("summary").and_then(|s| s.as_str()).unwrap_or(""), v.get("details").and_then(|s| s.as_str()).unwrap_or(""));
    let stop = ["true", "false", "null", "undefined", "options", "object", "string", "constructor", "prototype", "__proto__", "require", "import", "npm", "pip", "function"];
    let pkg_l = pkg.to_ascii_lowercase();
    for c in code.captures_iter(&text).chain(call.captures_iter(&text)) {
        let s = &c[1];
        let last = s.rsplit('.').next().unwrap_or(s);
        if s.to_ascii_lowercase() == pkg_l || last.len() < 3 || stop.contains(&last) || s.contains("node_modules") {
            continue;
        }
        push(&mut out, s);
    }
    out.truncate(8);
    (out, false)
}

/// Lines in the importing files that call (or import by name) one of the vulnerable functions.
pub fn call_sites(symbols: &[String], sources: &[(String, String)], importers: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    let lasts: HashSet<&str> = symbols.iter().map(|s| s.rsplit(['.', ':']).next().unwrap_or(s)).filter(|s| !s.is_empty()).collect();
    if lasts.is_empty() {
        return out;
    }
    let alt = lasts.iter().map(|s| regex::escape(s)).collect::<Vec<_>>().join("|");
    let Ok(re) = Regex::new(&format!(r"(?:^|[^\w$])(?:{alt})\s*\(|import\s*\{{[^}}]*\b(?:{alt})\b|from\s+[\w.]+\s+import\s+[^#\n]*\b(?:{alt})\b|\{{[^}}]*\b(?:{alt})\b[^}}]*\}}\s*=\s*require\(")) else { return out };
    for (path, text) in sources.iter().filter(|(p, _)| importers.contains(p)) {
        for (i, l) in text.lines().enumerate() {
            if re.is_match(l) {
                out.push(format!("{path}:{}", i + 1));
                if out.len() >= 5 {
                    return out;
                }
            }
        }
    }
    out
}

// ---------------------------------------------------------------------------
// SBOM

fn uuid_like(seed: &str) -> String {
    let h = crate::model::fingerprint(&[seed, "a"]) + &crate::model::fingerprint(&[seed, "b"]);
    format!("{}-{}-4{}-a{}-{}", &h[0..8], &h[8..12], &h[13..16], &h[17..20], &h[20..32])
}

fn root_name(root: &Path) -> String {
    root.canonicalize().ok().and_then(|p| p.file_name().map(|n| n.to_string_lossy().to_string())).unwrap_or_else(|| "project".into())
}

fn is_spdx_id(s: &str) -> bool {
    !s.contains(' ') && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '.' | '+'))
}

/// CycloneDX 1.5 JSON.
pub fn cyclonedx(root: &Path, deps: &[Dep], lic: &[Option<String>], created: &str) -> Value {
    let name = root_name(root);
    let mut seen = HashSet::new();
    let comps: Vec<Value> = deps
        .iter()
        .zip(lic)
        .filter(|(d, _)| seen.insert(purl(d)))
        .map(|(d, l)| {
            let mut c = json!({ "type": "library", "bom-ref": purl(d), "name": d.name, "version": d.version, "purl": purl(d), "scope": if d.dev { "optional" } else { "required" } });
            if let Some(l) = l {
                c["licenses"] = if is_spdx_id(l) { json!([{ "license": { "id": l } }]) } else { json!([{ "expression": l }]) };
            }
            c["properties"] = json!([{ "name": "wrkr:manifest", "value": d.manifest }, { "name": "wrkr:direct", "value": d.direct.to_string() }]);
            c
        })
        .collect();
    let mut direct: Vec<String> = deps.iter().filter(|d| d.direct).map(purl).collect::<HashSet<_>>().into_iter().collect();
    direct.sort();
    json!({
        "bomFormat": "CycloneDX",
        "specVersion": "1.5",
        "serialNumber": format!("urn:uuid:{}", uuid_like(&format!("{name}{created}{}", deps.len()))),
        "version": 1,
        "metadata": {
            "timestamp": created,
            "tools": { "components": [{ "type": "application", "name": "wrkr-security", "version": crate::VERSION }] },
            "component": { "type": "application", "bom-ref": format!("root:{name}"), "name": name },
        },
        "components": comps,
        "dependencies": [{ "ref": format!("root:{name}"), "dependsOn": direct }],
    })
}

/// SPDX 2.3 JSON.
pub fn spdx(root: &Path, deps: &[Dep], lic: &[Option<String>], created: &str) -> Value {
    let name = root_name(root);
    let mut seen = HashSet::new();
    let mut packages = vec![json!({
        "SPDXID": "SPDXRef-Root", "name": name, "downloadLocation": "NOASSERTION", "filesAnalyzed": false,
        "licenseConcluded": "NOASSERTION", "licenseDeclared": "NOASSERTION", "copyrightText": "NOASSERTION", "primaryPackagePurpose": "APPLICATION",
    })];
    let mut rels = vec![json!({ "spdxElementId": "SPDXRef-DOCUMENT", "relationshipType": "DESCRIBES", "relatedSpdxElement": "SPDXRef-Root" })];
    let mut n = 0usize;
    for (d, l) in deps.iter().zip(lic) {
        if !seen.insert(purl(d)) {
            continue;
        }
        n += 1;
        let id = format!("SPDXRef-Package-{n}");
        let declared = l.clone().filter(|l| l.split([' ', '(', ')']).filter(|t| !t.is_empty() && !matches!(*t, "OR" | "AND" | "WITH")).all(is_spdx_id)).unwrap_or_else(|| "NOASSERTION".into());
        packages.push(json!({
            "SPDXID": id, "name": d.name, "versionInfo": d.version, "downloadLocation": "NOASSERTION", "filesAnalyzed": false,
            "licenseConcluded": "NOASSERTION", "licenseDeclared": declared, "copyrightText": "NOASSERTION",
            "externalRefs": [{ "referenceCategory": "PACKAGE-MANAGER", "referenceType": "purl", "referenceLocator": purl(d) }],
        }));
        // DEV_DEPENDENCY_OF reads "<element> is a dev dependency of <related>"
        rels.push(if d.dev {
            json!({ "spdxElementId": id, "relationshipType": "DEV_DEPENDENCY_OF", "relatedSpdxElement": "SPDXRef-Root" })
        } else {
            json!({ "spdxElementId": "SPDXRef-Root", "relationshipType": "DEPENDS_ON", "relatedSpdxElement": id })
        });
    }
    json!({
        "spdxVersion": "SPDX-2.3",
        "dataLicense": "CC0-1.0",
        "SPDXID": "SPDXRef-DOCUMENT",
        "name": format!("{name} dependencies"),
        "documentNamespace": format!("https://thewrkr.com/spdx/{name}-{}", uuid_like(&format!("{name}{created}"))),
        "creationInfo": { "created": created, "creators": [format!("Tool: wrkr-security-{}", crate::VERSION)] },
        "packages": packages,
        "relationships": rels,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dep(eco: &str, name: &str, ver: &str, dev: bool) -> Dep {
        Dep { ecosystem: eco.into(), name: name.into(), version: ver.into(), manifest: "package-lock.json".into(), dev, direct: true, parents: vec![] }
    }

    #[test]
    fn purls() {
        assert_eq!(purl(&dep("npm", "@babel/core", "7.0.0", false)), "pkg:npm/%40babel/core@7.0.0");
        assert_eq!(purl(&dep("PyPI", "Django_REST.framework", "1.0", false)), "pkg:pypi/django-rest-framework@1.0");
        assert_eq!(purl(&dep("Maven", "org.apache.logging.log4j:log4j-core", "2.14.1", false)), "pkg:maven/org.apache.logging.log4j/log4j-core@2.14.1");
        assert_eq!(purl(&dep("NuGet", "Newtonsoft.Json", "12.0.1", false)), "pkg:nuget/Newtonsoft.Json@12.0.1");
    }

    #[test]
    fn licence_policy() {
        let p = LicensePolicy { deny: vec!["GPL-3.0".into(), "AGPL-*".into()], warn: vec!["LGPL-*".into(), "MPL-2.0".into()], include_dev: false };
        assert_eq!(judge("GPL-3.0-only", &p), Some(Verdict::Deny("GPL-3.0-only".into())));
        assert_eq!(judge("GPL-3.0-or-later", &p), Some(Verdict::Deny("GPL-3.0-or-later".into())));
        assert_eq!(judge("AGPL-3.0", &p), Some(Verdict::Deny("AGPL-3.0".into())));
        assert_eq!(judge("(MIT OR GPL-3.0-only)", &p), None, "OR: you can pick MIT");
        assert_eq!(judge("MIT AND GPL-3.0-only", &p), Some(Verdict::Deny("GPL-3.0-only".into())));
        assert_eq!(judge("LGPL-2.1-only", &p), Some(Verdict::Warn("LGPL-2.1-only".into())));
        assert_eq!(judge("GPL-3.0-only OR MPL-2.0", &p), Some(Verdict::Warn("MPL-2.0".into())));
        assert_eq!(judge("MIT", &p), None);
        assert_eq!(judge("GPL-2.0-only", &p), None);
    }

    #[test]
    fn typosquats() {
        assert_eq!(typosquat("npm", "lodahs"), Some("lodash"));
        assert_eq!(typosquat("npm", "crossenv"), Some("cross-env"));
        assert_eq!(typosquat("npm", "expresss"), Some("express"));
        assert_eq!(typosquat("npm", "lodash-js"), Some("lodash"));
        assert_eq!(typosquat("PyPI", "reqeusts"), Some("requests"));
        assert_eq!(typosquat("PyPI", "python-requests"), Some("requests"));
        assert_eq!(typosquat("crates.io", "serde_jsom"), Some("serde_json"));
        // popular names, their legit neighbours and short names are left alone
        for (e, n) in [("npm", "lodash"), ("npm", "preact"), ("npm", "react-dom"), ("npm", "color"), ("npm", "left-pad"), ("npm", "safer-buffer"), ("npm", "gaxios"), ("npm", "through"), ("npm", "enquirer"), ("npm", "ws"), ("PyPI", "Python_DateUtil"), ("PyPI", "PyYAML"), ("npm", "@types/node")] {
            assert_eq!(typosquat(e, n), None, "{e} {n}");
        }
    }

    #[test]
    fn symbols_and_call_sites() {
        let go = json!({"affected": [{"ecosystem_specific": {"imports": [{"path": "golang.org/x/net/html", "symbols": ["Parse", "ParseFragment"]}]}}]});
        assert_eq!(advisory_symbols(&go, "golang.org/x/net"), (vec!["Parse".to_string(), "ParseFragment".to_string()], true));
        let text = json!({"summary": "Command Injection in lodash", "details": "`lodash` versions prior to 4.17.21 are vulnerable to Command Injection via the `template` function."});
        assert_eq!(advisory_symbols(&text, "lodash"), (vec!["template".to_string()], false));
        let srcs = vec![
            ("a.js".to_string(), "const _ = require('lodash');\nconst t = _.template(input);\n".to_string()),
            ("b.js".to_string(), "const { merge } = require('lodash');\nmerge(a, b);\n".to_string()),
            ("c.py".to_string(), "from yaml import load, FullLoader\n".to_string()),
        ];
        assert_eq!(call_sites(&["template".into()], &srcs, &["a.js".into(), "b.js".into()]), vec!["a.js:2"]);
        assert_eq!(call_sites(&["_.merge".into()], &srcs, &["a.js".into(), "b.js".into()]), vec!["b.js:1", "b.js:2"]);
        assert!(call_sites(&["template".into()], &srcs, &["b.js".into()]).is_empty());
        assert_eq!(call_sites(&["yaml.load".into()], &srcs, &["c.py".into()]), vec!["c.py:1"]);
    }

    #[test]
    fn sboms_have_the_required_fields() {
        let deps = vec![dep("npm", "lodash", "4.17.15", false), dep("npm", "jest", "29.0.0", true), dep("npm", "lodash", "4.17.15", false)];
        let lic = vec![Some("MIT".into()), Some("(MIT OR Apache-2.0)".into()), Some("MIT".into())];
        let c = cyclonedx(Path::new("."), &deps, &lic, "2026-12-11T00:00:00Z");
        assert_eq!(c["bomFormat"], "CycloneDX");
        assert_eq!(c["specVersion"], "1.5");
        assert_eq!(c["components"].as_array().unwrap().len(), 2, "duplicates merged");
        assert_eq!(c["components"][0]["licenses"][0]["license"]["id"], "MIT");
        assert_eq!(c["components"][1]["licenses"][0]["expression"], "(MIT OR Apache-2.0)");
        assert_eq!(c["components"][1]["scope"], "optional");
        assert!(c["serialNumber"].as_str().unwrap().starts_with("urn:uuid:"));
        let s = spdx(Path::new("."), &deps, &lic, "2026-12-11T00:00:00Z");
        assert_eq!(s["spdxVersion"], "SPDX-2.3");
        assert_eq!(s["packages"].as_array().unwrap().len(), 3, "root + 2");
        assert_eq!(s["packages"][1]["licenseDeclared"], "MIT");
        assert_eq!(s["packages"][2]["licenseDeclared"], "(MIT OR Apache-2.0)");
        assert_eq!(s["packages"][1]["externalRefs"][0]["referenceLocator"], "pkg:npm/lodash@4.17.15");
        let rels = s["relationships"].as_array().unwrap();
        assert!(rels.iter().any(|r| r["relationshipType"] == "DEV_DEPENDENCY_OF" && r["relatedSpdxElement"] == "SPDXRef-Root"));
    }
}

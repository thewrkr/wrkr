//! `--pr <number|url>`: get the pull request's unified diff, so only what the PR changes
//! is reported. Order: the GitHub CLI (`gh pr diff`, uses its own sign-in), then the
//! GitHub REST API with GITHUB_TOKEN / GH_TOKEN / WRKR_GIT_TOKEN (GITHUB_API_URL for
//! GitHub Enterprise). Run it in a checkout of the PR's head (CI does this) so line
//! numbers match the files scanned. Other git hosts: pass their diff with `--diff -`.

use std::path::Path;
use std::process::Command;

pub struct PrRef {
    pub repo: Option<String>,
    pub number: u64,
}

pub fn parse_ref(s: &str) -> Option<PrRef> {
    let s = s.trim().trim_end_matches('/');
    if let Ok(n) = s.trim_start_matches('#').parse::<u64>() {
        return Some(PrRef { repo: None, number: n });
    }
    // https://github.com/<owner>/<repo>/pull/<n>[/files]
    let parts: Vec<&str> = s.split('/').collect();
    let i = parts.iter().position(|p| *p == "pull" || *p == "pulls")?;
    let number = parts.get(i + 1)?.parse().ok()?;
    if i < 2 {
        return None;
    }
    Some(PrRef { repo: Some(format!("{}/{}", parts[i - 2], parts[i - 1])), number })
}

/// owner/repo from GITHUB_REPOSITORY or the origin remote.
pub fn repo_of(root: &Path) -> Option<String> {
    if let Ok(r) = std::env::var("GITHUB_REPOSITORY") {
        if r.contains('/') {
            return Some(r);
        }
    }
    let out = Command::new("git").arg("-C").arg(root).args(["remote", "get-url", "origin"]).output().ok()?;
    let url = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let path = url.trim_end_matches(".git").rsplitn(3, |c| c == '/' || c == ':').take(2).collect::<Vec<_>>();
    (path.len() == 2).then(|| format!("{}/{}", path[1], path[0]))
}

pub fn diff(root: &Path, arg: &str) -> anyhow::Result<(String, PrRef)> {
    let r = parse_ref(arg).ok_or_else(|| anyhow::anyhow!("--pr wants a number or a pull request URL, got {arg:?}"))?;
    let mut gh = Command::new("gh");
    gh.current_dir(root).args(["pr", "diff", arg.trim()]);
    if let Ok(out) = gh.output() {
        if out.status.success() && !out.stdout.is_empty() {
            return Ok((String::from_utf8_lossy(&out.stdout).into_owned(), r));
        }
    }
    let repo = r.repo.clone().or_else(|| repo_of(root)).ok_or_else(|| anyhow::anyhow!("--pr {arg}: cannot tell which GitHub repository (set GITHUB_REPOSITORY=owner/repo or pass the PR URL)"))?;
    let token = ["GITHUB_TOKEN", "GH_TOKEN", "WRKR_GIT_TOKEN"].iter().find_map(|k| std::env::var(k).ok().filter(|v| !v.is_empty()));
    let api = std::env::var("GITHUB_API_URL").unwrap_or_else(|_| "https://api.github.com".into());
    let url = format!("{}/repos/{}/pulls/{}", api.trim_end_matches('/'), repo, r.number);
    crate::install_crypto();
    let client = reqwest::blocking::Client::builder().user_agent(concat!("wrkr-security/", env!("CARGO_PKG_VERSION"))).build()?;
    let mut req = client.get(&url).header("accept", "application/vnd.github.v3.diff");
    if let Some(t) = token {
        req = req.bearer_auth(t);
    }
    let res = req.send().map_err(|e| anyhow::anyhow!("--pr {arg}: cannot reach {api}: {e}"))?;
    let status = res.status();
    if !status.is_success() {
        anyhow::bail!("--pr {arg}: GitHub answered {status} for {repo}#{} (install and sign in to gh, or set GITHUB_TOKEN)", r.number);
    }
    Ok((res.text()?, r))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_numbers_and_urls() {
        assert_eq!(parse_ref("12").unwrap().number, 12);
        assert_eq!(parse_ref("#7").unwrap().number, 7);
        let u = parse_ref("https://github.com/acme/shop/pull/42/files").unwrap();
        assert_eq!((u.repo.as_deref(), u.number), (Some("acme/shop"), 42));
        assert!(parse_ref("main").is_none());
    }
}

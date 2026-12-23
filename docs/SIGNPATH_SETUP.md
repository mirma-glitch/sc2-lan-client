# Free Code Signing Setup (SignPath Foundation)

This repo is pre-configured to build and Authenticode-sign `src/sc2/native/GuestInputUnlock.exe` for free using **SignPath Foundation** (Microsoft-trusted root CA — allowed by Windows 11 Smart App Control).

## Step-by-Step Setup

1. **Push this repository to a public GitHub repo** (MIT license is already in `package.json`, and the required Code Signing Policy is already in `README.md`).
2. **Apply for SignPath Foundation (Free OSS):**
   - Go to https://signpath.org/about/open-source/ and submit your public GitHub repository URL.
   - Wait for approval email (typically a few business days).
3. **Configure SignPath Project:**
   - In the SignPath dashboard, connect your GitHub repository as a Trusted Build System (`GitHub Actions`).
   - Create an Artifact Configuration matching `GuestInputUnlock.exe` inside the uploaded artifact (`unsigned-helper`).
   - Create a Signing Policy (e.g., `release-signing`).
   - Generate an **API Token** for the GitHub Actions submitter user.
4. **Add GitHub Repo Secrets & Variables:**
   - In GitHub: **Settings → Secrets and variables → Actions**
   - Under **Secrets**, add:
     - `SIGNPATH_API_TOKEN`: your SignPath API token
   - Under **Variables**, add:
     - `SIGNPATH_ORGANIZATION_ID`: your SignPath Organization ID (UUID)
     - `SIGNPATH_PROJECT_SLUG`: your SignPath Project slug (e.g., `sc2-lan-client`)
     - `SIGNPATH_SIGNING_POLICY_SLUG`: your SignPath Signing Policy slug (e.g., `release-signing`)
5. **Run the Signing Workflow:**
   - In GitHub: **Actions → Build and Sign GuestInputUnlock.exe (SignPath) → Run workflow**.
   - Approve the signing request in SignPath if your policy requires manual approval.
   - Download the `signed-GuestInputUnlock` artifact from the completed workflow run.
6. **Ship the Signed Binary:**
   - Replace `src/sc2/native/GuestInputUnlock.exe` with the downloaded signed `GuestInputUnlock.exe`.
   - Verify locally:
     ```powershell
     .\scripts\build-and-sign-helper.ps1 -VerifyOnly
     ```
   - Confirm `Sig Status : Valid` and `Timestamped : Yes`. `ensureHelperExe()` will automatically preserve the signed binary without recompiling it.

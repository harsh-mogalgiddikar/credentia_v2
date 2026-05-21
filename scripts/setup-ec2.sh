#!/bin/bash
# ─────────────────────────────────────────────────────────────────────────────
# Credencia — EC2 Initial Setup Script
# Run ONCE on a fresh Ubuntu 22.04 EC2 instance as the ubuntu user.
# After this completes, add GitHub Secrets and push to main to deploy.
# ─────────────────────────────────────────────────────────────────────────────
set -e

echo "=== [1/3] Updating system packages ==="
sudo apt-get update -y
sudo apt-get upgrade -y
sudo apt-get install -y ca-certificates curl gnupg lsb-release git

echo "=== [2/3] Installing Docker CE + Compose plugin ==="
sudo install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg \
  | sudo gpg --dearmor -o /etc/apt/keyrings/docker.gpg
sudo chmod a+r /etc/apt/keyrings/docker.gpg

echo \
  "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] \
  https://download.docker.com/linux/ubuntu $(lsb_release -cs) stable" \
  | sudo tee /etc/apt/sources.list.d/docker.list > /dev/null

sudo apt-get update -y
sudo apt-get install -y \
  docker-ce docker-ce-cli containerd.io \
  docker-buildx-plugin docker-compose-plugin

sudo systemctl enable docker
sudo systemctl start docker
sudo usermod -aG docker ubuntu
echo "Docker $(docker --version) installed"

echo "=== [3/3] Cloning repository ==="
cd /home/ubuntu
git clone https://github.com/shreyaaassss/credencia-deployed-working credencia
echo "Repository cloned to /home/ubuntu/credencia"

echo ""
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo " Setup complete! Add these secrets to GitHub:"
echo " (Repo → Settings → Secrets and variables → Actions)"
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo ""
echo "  EC2_HOST             = <your EC2 public IP>"
echo "  EC2_SSH_KEY          = <contents of credencia-deploy-key.pem>"
echo "  ORACLE_MNEMONIC      = <25-word Algorand mnemonic>"
echo "  SUPABASE_URL         = <https://xxx.supabase.co>"
echo "  SUPABASE_ANON_KEY    = <anon JWT>"
echo "  SUPABASE_SERVICE_KEY = <service_role JWT>"
echo "  SESSION_SECRET       = <64-char random hex>"
echo "  ADMIN_ADDRESSES      = <comma-separated Algorand addresses>"
echo "  PLATFORM_WALLET      = <Algorand wallet address>"
echo "  MOCK_KYC             = true"
echo ""
echo " Then push any commit to 'main' to trigger the first deployment."
echo " App will be live at: http://<your-ec2-public-ip>"
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"

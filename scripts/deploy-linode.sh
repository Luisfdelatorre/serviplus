#!/usr/bin/env bash
set -e

# ==============================================================================
# Serviplus Cloud Gateway Deployment Script for Linode / Ubuntu
# ==============================================================================

echo "🚀 Iniciando despliegue de Serviplus Cloud Gateway en Linode..."

# 1. Comprobar Node.js
if ! command -v node >/dev/null 2>&1; then
  echo "❌ Node.js no encontrado. Instalando Node.js LTS (v22)..."
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
  sudo apt-get install -y nodejs
fi

echo "✅ Node.js versión: $(node -v)"
echo "✅ npm versión: $(npm -v)"

# 2. Instalar PM2 globalmente si no está presente
if ! command -v pm2 >/dev/null 2>&1; then
  echo "📦 Instalando PM2..."
  sudo npm install -g pm2
fi

# 3. Configurar variables de entorno (.env)
if [ ! -f ".env" ]; then
  echo "⚙️ Creando archivo .env base para Cloud Gateway..."
  cp .env.example .env
  
  # Generar una clave secreta segura si no existe
  RANDOM_KEY=$(openssl rand -hex 16 2>/dev/null || date +%s%N | sha256sum | head -c 32)
  sed -i "s/CLOUD_SECRET_KEY=cambiar_por_clave_secreta_super_segura_123/CLOUD_SECRET_KEY=${RANDOM_KEY}/g" .env
  sed -i "s/CLOUD_ROLE=standalone/CLOUD_ROLE=gateway/g" .env
  sed -i "s/DB_DRIVER=adodb/DB_DRIVER=sqlite/g" .env
  sed -i "s/PORT=80/PORT=3000/g" .env
  echo "🔑 CLOUD_SECRET_KEY generada: ${RANDOM_KEY}"
  echo "⚠️ GUARDA ESTA CLAVE para configurarla en el PC local con Aldelo."
fi

# 4. Instalar dependencias raíz y compilar cliente React
echo "📦 Instalando dependencias de Node.js..."
npm install

echo "🔨 Compilando frontend React (Vite SPA)..."
cd client
npm install
npm run build
cd ..

# 5. Crear directorio de base de datos / datos e importar base inicial
mkdir -p data
if [ ! -f "data/serviplus.db" ]; then
  echo "🗄️ Inicializando base de datos SQLite..."
  npm run db:import || true
fi

# 6. Lanzar o recargar con PM2
echo "🚀 Arrancando proceso sp-cloud con PM2..."
pm2 start ecosystem.config.js --only sp-cloud
pm2 save

echo ""
echo "=============================================================================="
echo "🎉 ¡Serviplus Cloud Gateway está activo y corriendo en Linode!"
echo "=============================================================================="
echo "Comandos útiles:"
echo "  - Ver logs en vivo:        pm2 logs sp-cloud"
echo "  - Estado del proceso:      pm2 status"
echo "  - Reiniciar gateway:       pm2 restart sp-cloud"
echo ""
echo "📌 Para exponer en el puerto 80/443 con Nginx y SSL gratis (Certbot):"
echo "   Revisa la plantilla en: scripts/nginx-linode.conf"
echo "=============================================================================="

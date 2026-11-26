/**
 * Demo interactivo de Serviplus Cloud Gateway & Aldelo Hybrid Bridge
 * Ejecuta ambos extremos en tu máquina para demostrar el ciclo completo en vivo:
 * 1. Linode Cloud Gateway (Puerto 3001)
 * 2. Windows Restaurant Bridge Agent
 * 3. Sincronización de menú en tiempo real
 * 4. Envío de pedido web desde la nube hacia el restaurante local
 * 5. Notificación de pedido nativo desde Aldelo hacia la pantalla KDS en la nube
 */

const http = require('http');
const express = require('express');
const initCloudBridgeServer = require('../server/cloudBridgeServer');
const { io: ClientSocket } = require('socket.io-client');

const DEMO_PORT = 3001;
const DEMO_STORE = 'demo_restaurante';
const DEMO_SECRET = 'demo_secret_key_123';

console.log('================================================================');
console.log('       INICIANDO DEMO EN VIVO: SERVIPLUS HYBRID CLOUD BRIDGE    ');
console.log('================================================================\n');

// -------------------------------------------------------------
// FASE 1: Montar Cloud Gateway (Simula el Servidor en Linode)
// -------------------------------------------------------------
console.log('☁️  [FASE 1] Levantando Cloud Gateway (simulando Linode en puerto ' + DEMO_PORT + ')...');

const app = express();
app.use(express.json());
const server = http.createServer(app);

const gateway = initCloudBridgeServer(server, {
  secretKey: DEMO_SECRET
});

// Endpoint de estado
app.get('/api/bridge/status', (req, res) => {
  res.json({ success: true, ...gateway.getStatus() });
});

// Endpoint de menú en la nube
app.get('/api/menu', (req, res) => {
  const menuInfo = gateway.getMenu();
  const list = menuInfo && menuInfo.menu ? menuInfo.menu : [];
  if (!list || list.length === 0) return res.status(503).json({ error: 'Menú no disponible aún' });
  res.json({ success: true, count: list.length, categories: list });
});

// Endpoint de pedidos web (Kiosko o Web Checkout)
app.post('/api/orders', (req, res) => {
  const order = req.body;
  console.log(`\n💳 [Linode Web] Recibido pedido web pagado #${order.orderId} ($${order.total})`);
  const cloudOrderId = gateway.dispatchPaidOrder(order, DEMO_STORE);
  res.json({
    success: true,
    cloudOrderId,
    message: 'Enviado inmediatamente al restaurante local'
  });
});

// KDS en la nube conectado
gateway.io.on('connection', (sock) => {
  sock.on('kds:register', () => {
    console.log('📺 [Linode KDS] Pantalla de Cocina conectada al Cloud');
  });
});

server.listen(DEMO_PORT, async () => {
  console.log(`✅ [Linode Cloud] Gateway escuchando en http://localhost:${DEMO_PORT}\n`);

  await sleep(1000);

  // -------------------------------------------------------------
  // FASE 2: Conectar Agente Local de Windows (Restaurante)
  // -------------------------------------------------------------
  console.log('🖥️  [FASE 2] Conectando Agente Local Windows (Restaurante con Aldelo)...');

  const localSocket = ClientSocket(`http://localhost:${DEMO_PORT}`, {
    auth: {
      secretKey: DEMO_SECRET,
      storeId: DEMO_STORE,
      clientType: 'aldelo_windows_agent'
    },
    reconnection: true
  });

  localSocket.on('connect', async () => {
    console.log(`✅ [Agente Windows] Conectado exitosamente al Cloud Gateway! (Socket ID: ${localSocket.id})\n`);

    await sleep(800);

    // -------------------------------------------------------------
    // FASE 3: Sincronización de Menú desde Aldelo a Linode
    // -------------------------------------------------------------
    console.log('📋 [FASE 3] Sincronizando catálogo de productos desde Aldelo hacia la nube...');
    const demoMenu = [
      {
        CategoryID: 1,
        CategoryName: 'Kebabs & Platos Fuertes',
        items: [
          { MenuItemID: 101, MenuItemText: 'Kebab Mixto Especial', Price: 22000, Available: true },
          { MenuItemID: 102, MenuItemText: 'Kebab de Pollo Clásico', Price: 18000, Available: true },
          { MenuItemID: 103, MenuItemText: 'Kebab de Carne Asada', Price: 20000, Available: true }
        ]
      },
      {
        CategoryID: 2,
        CategoryName: 'Bebidas & Acompañamientos',
        items: [
          { MenuItemID: 201, MenuItemText: 'Papas a la Francesa Grandes', Price: 8000, Available: true },
          { MenuItemID: 202, MenuItemText: 'Limonada de Coco', Price: 9000, Available: true }
        ]
      }
    ];

    localSocket.emit('menu:sync_data', {
      storeId: DEMO_STORE,
      menu: demoMenu,
      productCount: demoMenu.length,
      syncedAt: new Date().toISOString()
    });

    await sleep(1000);

    // Consultar el endpoint público de Linode para verificar
    const cloudMenu = await fetchJson(`http://localhost:${DEMO_PORT}/api/menu`);
    console.log(`🌐 [Verificación Cloud /api/menu] Éxito! Categorías disponibles: ${cloudMenu.count}`);
    cloudMenu.categories.forEach(cat => {
      console.log(`   🏷️  ${cat.CategoryName} (${cat.items.length} productos)`);
    });
    console.log('');

    await sleep(1000);

    // -------------------------------------------------------------
    // FASE 4: Pedido Web entra en Linode -> Se envía a Windows
    // -------------------------------------------------------------
    console.log('🛒 [FASE 4] Simulando compra web en Linode (Kiosko Online / Domicilios)...');

    // Manejador en el Agente Local para recibir la orden
    localSocket.on('order:paid', (orderData) => {
      console.log(`\n🖨️  [Agente Windows] ¡ORDEN RECIBIDA DESDE LA NUBE!`);
      console.log(`   📦 Orden #${orderData.orderId} | Cliente/Mesa: ${orderData.customerName || orderData.table}`);
      console.log(`   💰 Total: $${orderData.total}`);
      console.log(`   🖨️  [ESC/POS Térmica] Imprimiendo comanda de cocina automáticamente...`);
      console.log(`   💾 [Aldelo Jet OLEDB] Inyectando en kebab.mdb (OrderHeaders + OrderTransactions)...`);
      
      // Enviar confirmación de vuelta
      localSocket.emit('order:aldelo_confirmed', {
        cloudOrderId: orderData.cloudOrderId,
        aldeloOrderId: 4501,
        receiptCode: 'REC-4501',
        receiptUrl: 'http://localhost:3001/receipt/4501'
      });
      console.log(`   ✅ [Agente Windows] Confirmación enviada a la nube (Aldelo Order ID: 4501).\n`);
    });

    // Enviar pedido al endpoint de la nube
    await postJson(`http://localhost:${DEMO_PORT}/api/orders`, {
      orderId: 'WEB-1092',
      customerName: 'Carlos Gómez (Web Kiosk)',
      table: 'Mesa Web #3',
      total: 39000,
      paymentMethod: 'WOMPI_QR',
      items: [
        { name: 'Kebab Mixto Especial', qty: 1, price: 22000 },
        { name: 'Papas a la Francesa Grandes', qty: 1, price: 8000 },
        { name: 'Limonada de Coco', qty: 1, price: 9000 }
      ]
    });

    await sleep(1500);

    // -------------------------------------------------------------
    // FASE 5: Pedido nativo en Aldelo POS -> Se proyecta en la nube
    // -------------------------------------------------------------
    console.log('🛎️  [FASE 5] Simulando pedido tomado por mesero en Aldelo POS físicamente...');
    console.log('   👤 Mesero abre mesa 7 y registra 2 Kebabs en Aldelo.');
    console.log('   🔍 Agente Windows detecta nuevo registro en OrderHeaders (OrderID: 4502)...');

    localSocket.emit('order:aldelo_native', {
      storeId: DEMO_STORE,
      order: {
        id: 4502,
        orderNumber: '4502',
        tableName: 'Mesa 7 - Salón Principal',
        serverName: 'Mesero Andrés',
        total: 36000,
        status: 'PREPARING',
        items: [
          { name: 'Kebab de Pollo Clásico', qty: 2, price: 18000 }
        ]
      }
    });

    await sleep(1200);

    // -------------------------------------------------------------
    // FASE 6: Diagnóstico final del Bridge
    // -------------------------------------------------------------
    console.log('\n📊 [FASE 6] Verificando estado en vivo del Bridge Gateway (/api/bridge/status)...');
    const status = await fetchJson(`http://localhost:${DEMO_PORT}/api/bridge/status`);
    console.log('   Estado del Gateway:', JSON.stringify(status, null, 2));

    console.log('\n================================================================');
    console.log('   🎉 ¡DEMO COMPLETADO CON ÉXITO AL 100%!                       ');
    console.log('   - Linode y Aldelo se comunican sin perder pedidos.           ');
    console.log('   - Menú sincronizado en tiempo real.                          ');
    console.log('   - Pedidos web se imprimen e inyectan en local.               ');
    console.log('   - Pedidos de Aldelo aparecen en las pantallas en la nube.    ');
    console.log('================================================================\n');

    // Cerrar conexiones y terminar demo
    localSocket.disconnect();
    server.close(() => {
      console.log('🛑 Demo finalizado. Servidor y socket cerrados limpiamente.');
      process.exit(0);
    });
  });
});

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function fetchJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try { resolve(JSON.parse(data)); } catch (e) { resolve(data); }
      });
    }).on('error', reject);
  });
}

function postJson(url, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data)
      }
    }, (res) => {
      let respData = '';
      res.on('data', chunk => respData += chunk);
      res.on('end', () => {
        try { resolve(JSON.parse(respData)); } catch (e) { resolve(respData); }
      });
    });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

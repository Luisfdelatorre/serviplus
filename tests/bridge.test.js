const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { io: Client } = require('socket.io-client');
const initCloudBridgeServer = require('../server/cloudBridgeServer');
const aldeloService = require('../server/aldeloService');

test('CloudBridge: aldeloService expone getMenuChecksum y getMaxOrderId', async () => {
  const checksum = await aldeloService.getMenuChecksum();
  assert.ok(typeof checksum === 'string' || checksum === null, 'Checksum debe ser string o null');

  const maxId = await aldeloService.getMaxOrderId();
  assert.ok(typeof maxId === 'number', 'MaxOrderId debe ser numérico');
});

test('CloudBridge Gateway: autenticación, menú sync, cola de pedidos e inyección nativa', async () => {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, resolve));
  const port = server.address().port;
  const testSecret = 'test_secret_123';

  let menuUpdatedCalled = false;
  let orderFromAldeloCalled = false;

  const gateway = initCloudBridgeServer(server, {
    secretKey: testSecret,
    onMenuUpdated: (menu) => {
      menuUpdatedCalled = true;
    },
    onOrderFromAldelo: (order) => {
      orderFromAldeloCalled = true;
    }
  });

  const url = `http://127.0.0.1:${port}`;

  // 1. Probar que rechaza agente con secretKey incorrecta
  const badClient = Client(url, {
    transports: ['websocket'],
    auth: {
      clientType: 'aldelo_windows_agent',
      storeId: 'test_store',
      secretKey: 'clave_invalida'
    }
  });

  await new Promise((resolve) => {
    badClient.on('connect_error', (err) => {
      assert.ok(err.message.includes('Autenticación inválida'));
      badClient.disconnect();
      resolve();
    });
  });

  // 2. Probar que encola orden si el agente aún no está conectado
  const queuedOrderId = gateway.dispatchPaidOrder({
    id: 999,
    items: [{ id: 1, name: 'Kebab pollo' }],
    total: 25000
  }, 'test_store');

  assert.equal(queuedOrderId, 999);
  const statusBefore = gateway.getStatus();
  assert.equal(statusBefore.pendingQueueLength, 1, 'Debe haber 1 orden en cola');

  // 3. Conectar agente legítimo
  const goodClient = Client(url, {
    transports: ['websocket'],
    auth: {
      clientType: 'aldelo_windows_agent',
      storeId: 'test_store',
      secretKey: testSecret
    }
  });

  // El agente legítimo debe recibir inmediatamente la orden en cola
  const receivedQueuedOrder = await new Promise((resolve) => {
    goodClient.on('order:paid', (order) => {
      resolve(order);
    });
  });

  assert.equal(receivedQueuedOrder.id, 999);
  assert.equal(receivedQueuedOrder.status, 'PAID_PENDING_ALDELO');

  // 4. Probar sincronización de menú
  const sampleMenu = [
    { id: 1, name: 'Kebab', items: [{ id: 623, name: 'Kebab pollo', price: 18000 }] }
  ];

  goodClient.emit('menu:sync_data', {
    menu: sampleMenu,
    productCount: 1,
    syncedAt: new Date().toISOString()
  });

  // Esperar propagación en memoria
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(menuUpdatedCalled, true, 'onMenuUpdated callback debió ejecutarse');
  const gwMenu = gateway.getMenu();
  assert.equal(gwMenu.menu.length, 1);
  assert.equal(gwMenu.hasLocalAgent, true);

  // 5. Probar recepción de orden nativa digitada en Aldelo
  goodClient.emit('order:aldelo_native', {
    storeId: 'test_store',
    order: {
      id: 888,
      tableName: 'Mesa 4',
      total: 35000,
      items: [{ name: 'Shawarma mixto', quantity: 2 }]
    }
  });

  await new Promise((r) => setTimeout(r, 100));
  assert.equal(orderFromAldeloCalled, true, 'onOrderFromAldelo callback debió ejecutarse');
  assert.ok(gateway.storeData.activeOrders[888]);
  assert.equal(gateway.storeData.activeOrders[888].tableName, 'Mesa 4');

  // Cerrar sockets y servidor
  goodClient.disconnect();
  await new Promise((resolve) => server.close(resolve));
});

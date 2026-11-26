/**
 * Serviplus Cloud Gateway - Módulo de Servidor para Linode (serviplus.upaysolutions.app)
 * Se ejecuta en el servidor Node.js/Express en Linode.
 *
 * Funcionalidades Clave:
 * 1. Conexión de Agentes Locales Windows (Aldelo) mediante WebSockets autenticados.
 * 2. Recepción de catálogo de Aldelo (`menu:sync_data`) y distribución hacia Kioscos/Web.
 * 3. Recepción de órdenes nativas digitadas en Aldelo (`order:aldelo_native`) y broadcast a KDS/Turnos.
 * 4. Cola de reintentos para órdenes web pagadas si el PC local se desconecta temporalmente.
 */

const { Server } = require('socket.io');

function initCloudBridgeServer(httpServerOrIo, options = {}) {
  const secretKey = options.secretKey || process.env.CLOUD_SECRET_KEY || 'serviplus_hybrid_secret_v1';
  const onMenuUpdated = options.onMenuUpdated || null;
  const onOrderFromAldelo = options.onOrderFromAldelo || null;

  // Estado en memoria del Gateway en la nube
  const storeData = {
    menu: [],
    categories: [],
    lastMenuSync: null,
    connectedAgents: {}, // socketId -> { storeId, connectedAt, agentName }
    pendingOrdersQueue: {}, // storeId -> Array de órdenes en espera de envío
    activeOrders: {} // orderId -> detalle de orden
  };

  // Reusar instancia de Socket.IO existente o crear una nueva si se pasa httpServer
  let io;
  if (httpServerOrIo && typeof httpServerOrIo.on === 'function' && httpServerOrIo.sockets) {
    io = httpServerOrIo;
  } else {
    io = new Server(httpServerOrIo, {
      cors: { origin: '*' },
      path: '/socket.io'
    });
  }

  // Middleware de autenticación para agentes Windows
  io.use((socket, next) => {
    const auth = socket.handshake.auth || {};
    if (auth.clientType === 'aldelo_windows_agent') {
      if (auth.secretKey !== secretKey) {
        console.warn(`[Cloud Linode] ⛔ Rechazado intento de conexión con secretKey inválida desde ${socket.handshake.address}`);
        return next(new Error('Autenticación inválida de agente Windows'));
      }
    }
    next();
  });

  io.on('connection', (socket) => {
    const auth = socket.handshake.auth || {};

    // 1. Conexión del Agente Local Windows (Aldelo MDB)
    if (auth.clientType === 'aldelo_windows_agent') {
      const storeId = auth.storeId || 'store_principal';
      socket.join(`store:${storeId}`);

      storeData.connectedAgents[socket.id] = {
        storeId,
        agentName: auth.agentName || 'Aldelo Windows Agent',
        connectedAt: new Date().toISOString(),
        socketId: socket.id
      };

      console.log(`[Cloud Linode] 🖥️ Agente Windows Aldelo conectado para tienda "${storeId}" (Socket: ${socket.id})`);

      // Si había órdenes en cola pendientes para esta tienda, drenarlas de inmediato
      const queue = storeData.pendingOrdersQueue[storeId] || [];
      if (queue.length > 0) {
        console.log(`[Cloud Linode] ⚡ Drenando ${queue.length} órdenes en cola hacia el agente recién conectado...`);
        while (queue.length > 0) {
          const pendingOrder = queue.shift();
          socket.emit('order:paid', pendingOrder);
        }
      }

      // Registro explícito
      socket.on('store:register', (data) => {
        if (storeData.connectedAgents[socket.id]) {
          storeData.connectedAgents[socket.id].agentName = data.agentName || 'Aldelo Windows Agent';
          storeData.connectedAgents[socket.id].system = data.system || 'Aldelo MDB';
        }
        console.log(`[Cloud Linode] 📋 Tienda "${storeId}" registrada: ${data.agentName || ''}`);
      });

      // Recibir catálogo sincronizado desde Aldelo kebab.mdb
      socket.on('menu:sync_data', (payload) => {
        storeData.menu = payload.menu || [];
        storeData.lastMenuSync = payload.syncedAt || new Date().toISOString();
        const prodCount = payload.productCount || storeData.menu.length;
        console.log(`[Cloud Linode] 📋 Menú actualizado desde Aldelo (${prodCount} categorías).`);

        // Si se configuró callback de persistencia (ej. para guardar en SQLite en Linode)
        if (typeof onMenuUpdated === 'function') {
          try {
            onMenuUpdated(storeData.menu);
          } catch (mErr) {
            console.error('[Cloud Linode] Error en onMenuUpdated callback:', mErr.message);
          }
        }

        // Notificar a todos los Kioscos y comanderos web conectados
        io.emit('kiosk:menu_updated', {
          menu: storeData.menu,
          syncedAt: storeData.lastMenuSync
        });
      });

      // Recibir orden nueva digitada nativamente en terminales Aldelo
      socket.on('order:aldelo_native', (payload) => {
        const order = payload.order;
        if (!order || !order.id) return;

        console.log(`[Cloud Linode] 🔔 Orden nativa recibida desde Aldelo POS: #${order.id} (Mesa: ${order.tableName || order.tableId || 'Barra'})`);

        storeData.activeOrders[order.id] = {
          ...order,
          source: 'ALDELO_NATIVE',
          syncedAt: payload.syncedAt || new Date().toISOString()
        };

        if (typeof onOrderFromAldelo === 'function') {
          try {
            onOrderFromAldelo(order);
          } catch (e) {
            console.error('[Cloud Linode] Error en onOrderFromAldelo:', e.message);
          }
        }

        // Emitir a todas las pantallas de cocina (KDS) y tablero de turnos
        io.emit('kds:new_order', order);
        io.emit('kitchen:new_order', order);
        io.emit('turns:update', {
          orderId: order.id,
          orderNumber: order.orderNumber || order.id,
          status: order.status || 'PREPARING'
        });
      });

      // Confirmación de pedido web inyectado físicamente en Aldelo
      socket.on('order:aldelo_confirmed', (confirmation) => {
        const { cloudOrderId, aldeloOrderId, receiptCode, receiptUrl } = confirmation;
        console.log(`[Cloud Linode] ✅ Pedido #${aldeloOrderId} inyectado en Aldelo para orden web ${cloudOrderId}`);

        if (storeData.activeOrders[cloudOrderId]) {
          storeData.activeOrders[cloudOrderId].status = 'IN_ALDELO';
          storeData.activeOrders[cloudOrderId].aldeloOrderId = aldeloOrderId;
          storeData.activeOrders[cloudOrderId].receiptUrl = receiptUrl;
        }

        // Notificar al Kiosco y KDS
        io.emit(`order:confirmed:${cloudOrderId}`, confirmation);
        io.emit('kitchen:new_order', {
          orderId: aldeloOrderId,
          cloudOrderId,
          receiptCode,
          receiptUrl,
          order: storeData.activeOrders[cloudOrderId]
        });
      });

      socket.on('disconnect', () => {
        delete storeData.connectedAgents[socket.id];
        console.log(`[Cloud Linode] ⚠️ Agente Windows Aldelo desconectado (Socket: ${socket.id})`);
      });
    }

    // 2. Conexión de Kioscos web o pantallas que solicitan menú
    socket.on('kiosk:request_menu', () => {
      socket.emit('kiosk:menu_data', {
        menu: storeData.menu,
        syncedAt: storeData.lastMenuSync
      });
    });
  });

  return {
    io,
    storeData,

    /**
     * Devuelve el menú en caché para endpoints HTTP GET /api/menu
     */
    getMenu() {
      return {
        menu: storeData.menu,
        lastSync: storeData.lastMenuSync,
        hasLocalAgent: Object.keys(storeData.connectedAgents).length > 0
      };
    },

    /**
     * Obtiene el estado del Bridge y agentes conectados
     */
    getStatus() {
      const agents = Object.values(storeData.connectedAgents);
      const totalPending = Object.values(storeData.pendingOrdersQueue).reduce(
        (sum, q) => sum + (q ? q.length : 0),
        0
      );
      return {
        isGateway: true,
        connectedAgentsCount: agents.length,
        hasConnectedAgent: agents.length > 0,
        agents,
        lastMenuSync: storeData.lastMenuSync,
        menuCategoriesCount: storeData.menu.length,
        pendingQueueLength: totalPending
      };
    },

    /**
     * Dispara la inyección de una orden pagada hacia el agente Windows de la tienda
     */
    dispatchPaidOrder(orderData, storeId = 'store_principal') {
      const cloudOrderId = orderData.cloudOrderId || orderData.id || `ORD-${Date.now()}`;
      const payload = {
        ...orderData,
        cloudOrderId,
        status: 'PAID_PENDING_ALDELO',
        receivedAt: new Date().toISOString()
      };

      storeData.activeOrders[cloudOrderId] = payload;

      // Comprobar si hay agentes Windows conectados para esta tienda
      const hasAgent = Object.values(storeData.connectedAgents).some((a) => a.storeId === storeId);

      if (hasAgent) {
        console.log(`[Cloud Linode] Despachando orden pagada ${cloudOrderId} hacia agente Windows (${storeId})...`);
        io.to(`store:${storeId}`).emit('order:paid', payload);
      } else {
        console.warn(`[Cloud Linode] ⚠️ No hay agente Windows conectado para "${storeId}". Encolando orden ${cloudOrderId}...`);
        if (!storeData.pendingOrdersQueue[storeId]) {
          storeData.pendingOrdersQueue[storeId] = [];
        }
        storeData.pendingOrdersQueue[storeId].push(payload);
      }

      return cloudOrderId;
    }
  };
}

module.exports = initCloudBridgeServer;

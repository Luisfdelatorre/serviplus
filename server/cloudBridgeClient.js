/**
 * Serviplus Hybrid Bridge - Agente de Sincronización Local (Windows -> Linode)
 * Conecta kebab.mdb (Aldelo 2004/2016) en la máquina Windows con el servidor Cloud (Linode).
 *
 * Inspector Inteligente de 2 Canales:
 * 1. Canal Menú/Precios: Verifica cambios en MenuItems con checksum para no disparar
 *    sincronizaciones falsas cada vez que se vende una orden en Aldelo.
 * 2. Canal Órdenes Nativas: Detecta nuevas órdenes digitadas en terminales Aldelo
 *    (OrderHeaders con OrderID > lastSyncedOrderId) y las transmite al KDS/Turnos en Linode.
 * 3. Inyección Nube -> Aldelo: Inyecta pedidos pagados web en Aldelo y confirma a Linode.
 */

const { io } = require('socket.io-client');
const aldeloService = require('./aldeloService');
const receiptService = require('./receiptService');
const fs = require('fs');

class CloudBridgeClient {
  constructor(configGetter) {
    this.getConfig = typeof configGetter === 'function' ? configGetter : () => (configGetter || {});
    this.socket = null;
    this.isConnected = false;
    this.isSyncingMenu = false;
    this.isCheckingOrders = false;
    this.mdbWatcherDebounceTimer = null;
    this.periodicPollTimer = null;
    this.watchedMdbPath = null;
    this.storeId = 'store_principal';

    // Estado del inspector de 2 canales
    this.lastMenuChecksum = null;
    this.lastSyncedOrderId = 0;
    this.injectedAldeloOrderIds = new Set();
  }

  start() {
    const config = this.getConfig() || {};
    const cloud = config.cloud || {};

    const serverUrl = process.env.CLOUD_BASE_URL || cloud.baseUrl || 'https://serviplus.upaysolutions.app';
    this.storeId = process.env.CLOUD_STORE_ID || cloud.storeId || 'store_principal';
    const secretKey = process.env.CLOUD_SECRET_KEY || cloud.secretKey || 'serviplus_hybrid_secret_v1';

    console.log(`[Cloud Bridge] 🚀 Conectando a Linode Cloud (${serverUrl}) para tienda: "${this.storeId}"...`);

    this.socket = io(serverUrl, {
      path: '/socket.io',
      reconnection: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: 2000,
      reconnectionDelayMax: 10000,
      transports: ['websocket', 'polling'],
      auth: {
        storeId: this.storeId,
        secretKey,
        clientType: 'aldelo_windows_agent'
      }
    });

    this.setupListeners(this.storeId);
    this.startMdbWatcher(config);
    this.startPeriodicFallback();
  }

  /**
   * Vigilante de kebab.mdb en Windows con debounce de seguridad
   */
  startMdbWatcher(config) {
    if (aldeloService.getDriverName() !== 'adodb') {
      console.log(`[Cloud Bridge] Driver activo es "${aldeloService.getDriverName()}". Vigilante de MDB deshabilitado.`);
      return;
    }

    try {
      const connStr = config?.db?.connectionString || '';
      const match = connStr.match(/Data Source=([^;]+)/i);
      const mdbPath = (match && match[1]) ? match[1].trim() : 'C:\\SP\\B\\kebab.mdb';

      if (fs.existsSync(mdbPath)) {
        this.watchedMdbPath = mdbPath;
        console.log(`[Cloud Bridge] 👁️ Vigilando cambios en Aldelo MDB: ${mdbPath}`);

        fs.watchFile(mdbPath, { interval: 1500 }, (curr, prev) => {
          if (curr.mtime.getTime() !== prev.mtime.getTime()) {
            clearTimeout(this.mdbWatcherDebounceTimer);
            // Debounce de 2.5s para esperar a que Aldelo termine de escribir sus páginas
            this.mdbWatcherDebounceTimer = setTimeout(async () => {
              if (this.isConnected) {
                await this.handleMdbChange();
              }
            }, 2500);
          }
        });
      } else {
        console.warn(`[Cloud Bridge] Archivo MDB no encontrado para vigilar en: ${mdbPath}`);
      }
    } catch (err) {
      console.error('[Cloud Bridge] Error iniciando vigilante de MDB:', err.message);
    }
  }

  /**
   * Polling de respaldo cada 30 segundos por si Windows omite una notificación de disco
   */
  startPeriodicFallback() {
    this.periodicPollTimer = setInterval(async () => {
      if (this.isConnected && aldeloService.getDriverName() === 'adodb') {
        await this.checkNativeAldeloOrders().catch(() => {});
      }
    }, 30000);
  }

  setupListeners(storeId) {
    this.socket.on('connect', async () => {
      this.isConnected = true;
      console.log(`[Cloud Bridge] ✅ Enlace activo con Linode Cloud (Socket ID: ${this.socket.id})`);

      // Registrarse formalmente en la sala de la tienda
      this.socket.emit('store:register', {
        storeId,
        agentName: 'Serviplus Windows Aldelo Bridge',
        system: 'Aldelo MDB / OLEDB',
        timestamp: new Date().toISOString()
      });

      // Inicializar punteros para el inspector de 2 canales
      try {
        this.lastSyncedOrderId = await aldeloService.getMaxOrderId();
        this.lastMenuChecksum = await aldeloService.getMenuChecksum();
        console.log(`[Cloud Bridge] 📌 Punteros inicializados: Ultimo OrderID=#${this.lastSyncedOrderId}, ChecksumMenú=${this.lastMenuChecksum}`);
      } catch (e) {
        console.warn('[Cloud Bridge] Advertencia inicializando punteros:', e.message);
      }

      // Sincronizar catálogo inicial a la nube
      await this.syncMenuToCloud();
    });

    this.socket.on('disconnect', (reason) => {
      this.isConnected = false;
      console.warn(`[Cloud Bridge] ⚠️ Desconectado de Linode (${reason}). Reintentando automáticamente...`);
    });

    this.socket.on('connect_error', (err) => {
      console.error(`[Cloud Bridge] ❌ Error de conexión con Linode:`, err.message);
    });

    // Petición remota para forzar sincronización de catálogo
    this.socket.on('menu:request_sync', async () => {
      console.log('[Cloud Bridge] 🔄 Petición remota de resincronización de catálogo recibida desde Linode.');
      await this.syncMenuToCloud();
    });

    // Evento: Pedido pagado confirmado en Linode (ej. por Wompi QR o Kiosk web)
    this.socket.on('order:paid', async (cloudOrder) => {
      console.log(`[Cloud Bridge] 📥 Pedido pagado recibido de la nube (${cloudOrder.cloudOrderId || cloudOrder.id}). Inyectando en Aldelo...`);
      await this.handlePaidOrder(cloudOrder);
    });
  }

  /**
   * Manejador central cuando se detecta cambio en kebab.mdb
   * Discrimina inteligentemente si fue cambio de menú o venta de orden
   */
  async handleMdbChange() {
    try {
      // Canal 1: ¿Cambió el menú o precios?
      const currentChecksum = await aldeloService.getMenuChecksum();
      if (currentChecksum && currentChecksum !== this.lastMenuChecksum) {
        console.log(`[Cloud Bridge] 📋 Cambio real de catálogo detectado en Aldelo (${this.lastMenuChecksum} -> ${currentChecksum}).`);
        this.lastMenuChecksum = currentChecksum;
        await this.syncMenuToCloud();
      }

      // Canal 2: ¿Hay órdenes nuevas creadas en Aldelo POS (mesas/caja)?
      await this.checkNativeAldeloOrders();
    } catch (err) {
      console.error('[Cloud Bridge] Error en inspección de cambios de MDB:', err.message);
    }
  }

  /**
   * Canal 1: Lee el menú desde Aldelo y lo envía a Linode
   */
  async syncMenuToCloud() {
    if (this.isSyncingMenu) return;
    this.isSyncingMenu = true;

    try {
      const menu = await aldeloService.getMenu();
      const count = Array.isArray(menu) ? menu.length : 0;
      console.log(`[Cloud Bridge] Sincronizando catálogo con Linode (${count} categorías)...`);

      this.socket.emit('menu:sync_data', {
        menu,
        syncedAt: new Date().toISOString(),
        productCount: count
      });
      console.log('[Cloud Bridge] ✅ Catálogo sincronizado en Linode Cloud.');
    } catch (err) {
      console.error('[Cloud Bridge] ❌ Error sincronizando menú:', err.message);
    } finally {
      this.isSyncingMenu = false;
    }
  }

  /**
   * Canal 2: Detecta órdenes nuevas creadas en pantallas Aldelo y las sube a Linode
   */
  async checkNativeAldeloOrders() {
    if (this.isCheckingOrders) return;
    this.isCheckingOrders = true;

    try {
      const currentMax = await aldeloService.getMaxOrderId();
      if (currentMax > this.lastSyncedOrderId) {
        const activeOrders = await aldeloService.getActiveOrders();
        const nativeOrders = (activeOrders || []).filter(
          (o) => o.id > this.lastSyncedOrderId && !this.injectedAldeloOrderIds.has(o.id)
        );

        for (const order of nativeOrders) {
          console.log(`[Cloud Bridge] 📤 Nueva orden nativa de Aldelo #${order.id} detectada. Transmitiendo a Linode...`);
          this.socket.emit('order:aldelo_native', {
            storeId: this.storeId,
            order,
            syncedAt: new Date().toISOString()
          });
        }

        this.lastSyncedOrderId = currentMax;
      }
    } catch (err) {
      console.warn('[Cloud Bridge] Advertencia al comprobar órdenes nativas:', err.message);
    } finally {
      this.isCheckingOrders = false;
    }
  }

  /**
   * Canal 3: Inyecta una orden pagada desde la nube en la base local de Aldelo
   */
  async handlePaidOrder(cloudOrder) {
    try {
      const items = cloudOrder.items || [];
      const paymentMethod = cloudOrder.paymentMethod || 'WOMPI_QR';
      const transactionRef = cloudOrder.transactionRef || `CL-${Date.now()}`;
      const notes = cloudOrder.notes || `Kiosk Web - ${cloudOrder.customerName || 'Cliente'}`;

      // Inyectar en kebab.mdb mediante aldeloService
      const aldeloResult = await aldeloService.createOrder({
        employeeId: 1,
        orderType: cloudOrder.orderType || 1, // 1 = Dine-In, 2 = To-Go, etc.
        items: items.map((item) => ({
          menuItemId: item.id || item.menuItemId,
          quantity: item.quantity || 1,
          price: item.price,
          name: item.name,
          notes: item.notes || ''
        })),
        notes,
        paymentMethod,
        isPaid: true,
        transactionRef,
        wompiTransactionId: cloudOrder.wompiTransactionId || ''
      });

      const orderId = aldeloResult.orderId;
      console.log(`[Cloud Bridge] ✅ Pedido inyectado en Aldelo con OrderID: #${orderId}`);

      // Registrar para no rebotar esta orden como "nativa" en el siguiente scan
      this.injectedAldeloOrderIds.add(orderId);
      if (this.injectedAldeloOrderIds.size > 500) {
        const arr = Array.from(this.injectedAldeloOrderIds);
        this.injectedAldeloOrderIds = new Set(arr.slice(-200));
      }
      this.lastSyncedOrderId = Math.max(this.lastSyncedOrderId, orderId);

      // Generar recibo digital oficial
      const receiptInfo = receiptService.generateReceiptCode(orderId, new Date(), {
        customerName: cloudOrder.customerName,
        phone: cloudOrder.phone,
        total: cloudOrder.total
      });

      // Confirmar a Linode con el OrderID de Aldelo y el enlace de recibo
      this.socket.emit('order:aldelo_confirmed', {
        cloudOrderId: cloudOrder.cloudOrderId || cloudOrder.id,
        aldeloOrderId: orderId,
        receiptCode: receiptInfo.urlCode,
        receiptUrl: receiptInfo.fullUrl,
        confirmedAt: new Date().toISOString()
      });

      console.log(`[Cloud Bridge] Confirmación enviada a Linode. Recibo: ${receiptInfo.fullUrl}`);
    } catch (err) {
      console.error(`[Cloud Bridge] ❌ Falló la inyección del pedido en Aldelo:`, err.message);
      this.socket.emit('order:aldelo_failed', {
        cloudOrderId: cloudOrder.cloudOrderId || cloudOrder.id,
        error: err.message,
        failedAt: new Date().toISOString()
      });
    }
  }

  stop() {
    if (this.mdbWatcherDebounceTimer) {
      clearTimeout(this.mdbWatcherDebounceTimer);
      this.mdbWatcherDebounceTimer = null;
    }
    if (this.periodicPollTimer) {
      clearInterval(this.periodicPollTimer);
      this.periodicPollTimer = null;
    }
    if (this.watchedMdbPath) {
      fs.unwatchFile(this.watchedMdbPath);
      this.watchedMdbPath = null;
    }
    if (this.socket) {
      this.socket.disconnect();
      this.socket = null;
      this.isConnected = false;
      console.log('[Cloud Bridge] Agente detenido.');
    }
  }
}

// Permitir ejecución directa con: node server/cloudBridgeClient.js
if (require.main === module) {
  const appConfig = require('./config');
  const agent = new CloudBridgeClient(() => appConfig.getConfig());
  agent.start();

  process.on('SIGINT', () => {
    agent.stop();
    process.exit(0);
  });
}

module.exports = CloudBridgeClient;

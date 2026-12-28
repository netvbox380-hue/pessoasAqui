package br.com.pessoasaqui

import android.bluetooth.BluetoothProfile
import br.com.pessoasaqui.core.proximity.BleCryptoHandshakeEngine
import br.com.pessoasaqui.core.proximity.BleGattClientManager
import br.com.pessoasaqui.core.proximity.BlePacketFramingEngine
import br.com.pessoasaqui.core.proximity.BleSessionTokenManager
import br.com.pessoasaqui.data.remote.PessoasAquiNetworkClient
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.UUID

class BleGattDisconnectRecoveryTest {

    private class ControllableClientDriver : BleGattClientManager.BleGattClientDriver {
        var callback: BleGattClientManager.BleGattClientCallback? = null
        val writes = mutableListOf<ByteArray>()
        var autoCompleteWrite = true

        override fun connect(
            deviceAddress: String,
            autoConnect: Boolean,
            callback: BleGattClientManager.BleGattClientCallback
        ): Boolean {
            this.callback = callback
            callback.onConnectionStateChange(BleGattClientManager.GATT_SUCCESS, BluetoothProfile.STATE_CONNECTED)
            return true
        }

        override fun discoverServices(): Boolean {
            callback?.onServicesDiscovered(
                BleGattClientManager.GATT_SUCCESS,
                listOf(BleGattClientManager.SERVICE_UUID)
            )
            return true
        }

        override fun requestMtu(mtu: Int): Boolean {
            callback?.onMtuChanged(247, BleGattClientManager.GATT_SUCCESS)
            return true
        }

        override fun setCharacteristicNotification(charUuid: UUID, enabled: Boolean): Boolean = true

        override fun writeDescriptor(descUuid: UUID, value: ByteArray): Boolean {
            callback?.onDescriptorWrite(descUuid, BleGattClientManager.GATT_SUCCESS)
            return true
        }

        override fun writeCharacteristic(charUuid: UUID, value: ByteArray, writeType: Int): Boolean {
            writes.add(value.copyOf())
            if (autoCompleteWrite) {
                callback?.onCharacteristicWrite(charUuid, BleGattClientManager.GATT_SUCCESS)
            }
            return true
        }

        override fun disconnect() {}
        override fun close() {}
    }

    @Test
    fun disconnectDuringInFlightWriteResetsStateAndAllowsCleanReconnect() {
        val driver = ControllableClientDriver()
        driver.autoCompleteWrite = false // Simula escrita GATT travada / em voo no momento da desconexão

        val client = BleGattClientManager(
            framingEngine = BlePacketFramingEngine(),
            sessionManager = BleSessionTokenManager(),
            customDriver = driver
        )

        assertTrue(client.connect("AA:BB:CC:DD:EE:01"))
        assertEquals(BleGattClientManager.ConnectionState.READY, client.connectionState)

        // Enfileira 2 pacotes com escrita em voo sem ACK
        client.sendRawPacket(byteArrayOf(0x50, 0x01, 0x02))
        client.sendRawPacket(byteArrayOf(0x50, 0x03, 0x04))
        assertEquals(1, driver.writes.size)
        assertEquals(2, client.getQueuedPacketCount())

        // Desconexão explícita (ex.: watchdog timeout ou afastamento físico)
        client.disconnect()
        assertEquals(BleGattClientManager.ConnectionState.DISCONNECTED, client.connectionState)
        assertNull(client.connectedDeviceAddress)
        assertEquals(0, client.getQueuedPacketCount())

        // Reconexão a um novo peer: isWriting NÃO pode permanecer travado em true
        driver.writes.clear()
        driver.autoCompleteWrite = true
        assertTrue(client.connect("AA:BB:CC:DD:EE:02"))
        assertEquals(BleGattClientManager.ConnectionState.READY, client.connectionState)
        assertEquals("AA:BB:CC:DD:EE:02", client.connectedDeviceAddress)

        client.sendRawPacket(byteArrayOf(0x50, 0x09, 0x0A))
        assertEquals(1, driver.writes.size)
        assertEquals(0, client.getQueuedPacketCount())
    }

    @Test
    fun truncatedEncryptedNotificationIsRejectedSafely() {
        val driver = ControllableClientDriver()
        val sessions = BleSessionTokenManager()
        val framing = BlePacketFramingEngine()
        val client = BleGattClientManager(
            framingEngine = framing,
            sessionManager = sessions,
            customDriver = driver
        )
        val session = BleSessionTokenManager.BleProximitySession(
            sessionId = "sess-trunc-1",
            sessionToken = 0x12345678,
            localIdentityHash = "1111222233334444",
            peerIdentityHash = "5555666677778888",
            localRole = BleCryptoHandshakeEngine.ROLE_INITIATOR,
            encKey = ByteArray(32) { 2 },
            macKey = ByteArray(32) { 3 },
            sessionSalt = ByteArray(12) { 4 },
            createdAtMs = System.currentTimeMillis(),
            lastActiveMs = System.currentTimeMillis()
        )
        sessions.registerSession(session)
        client.activeSessionId = session.sessionId

        var errorSeen: String? = null
        var received = false
        client.onErrorListener = { errorSeen = it }
        client.onMessageReceivedListener = { _, _, _ -> received = true }

        val shortFragments = framing.fragment(
            payload = ByteArray(8) { 0x7F },
            mtu = 100,
            msgId = 7,
            frameType = BlePacketFramingEngine.FRAME_TYPE_DATA
        )
        shortFragments.forEach { client.processIncomingNotification(it) }

        assertFalse(received)
        assertTrue(errorSeen?.contains("truncado") == true || errorSeen != null)
    }

    @Test
    fun networkClientDisconnectSocketClearsConnectionStateSafely() {
        val networkClient = PessoasAquiNetworkClient()
        networkClient.disconnectSocket()
        assertFalse(networkClient.isWebSocketConnected)
    }
}

const { logError, logInfo, redactUrl } = require('../core/logger')

function registerDlnaHandlers(deps) {
  const { ipcMain, dlna } = deps
// --- DLNA / Casting ---
ipcMain.handle('dlna-discover', async () => {
  try {
    const devices = await dlna.discoverDevices()
    return { success: true, devices }
  } catch (e) {
    logError('DLNA: discover error: ' + e.message)
    return { success: false, error: e.message, devices: [] }
  }
})

ipcMain.handle('dlna-cast', async (_event, deviceIndex, videoUrl) => {
  try {
    const devices = await dlna.discoverDevices()
    if (deviceIndex < 0 || deviceIndex >= devices.length) {
      return { success: false, error: 'Device not found' }
    }
    const device = devices[deviceIndex]
    await dlna.setAvTransportUri(device, videoUrl)
    await dlna.playDevice(device)
    logInfo(`DLNA: cast to device[${deviceIndex}] url=${redactUrl(videoUrl).substring(0, 80)}`)
    return { success: true }
  } catch (e) {
    logError('DLNA: cast error: ' + e.message)
    return { success: false, error: e.message }
  }
})

ipcMain.handle('dlna-stop', async (_event, deviceIndex) => {
  try {
    const devices = await dlna.discoverDevices()
    if (deviceIndex < 0 || deviceIndex >= devices.length) {
      return { success: false, error: 'Device not found' }
    }
    await dlna.stopDevice(devices[deviceIndex])
    return { success: true }
  } catch (e) {
    logError('DLNA: stop error: ' + e.message)
    return { success: false, error: e.message }
  }
})

ipcMain.handle('dlna-pause', async (_event, deviceIndex) => {
  try {
    const devices = await dlna.discoverDevices()
    if (deviceIndex < 0 || deviceIndex >= devices.length) {
      return { success: false, error: 'Device not found' }
    }
    await dlna.pauseDevice(devices[deviceIndex])
    return { success: true }
  } catch (e) {
    logError('DLNA: pause error: ' + e.message)
    return { success: false, error: e.message }
  }
})

ipcMain.handle('dlna-set-volume', async (_event, deviceIndex, volume) => {
  try {
    const devices = await dlna.discoverDevices()
    if (deviceIndex < 0 || deviceIndex >= devices.length) {
      return { success: false, error: 'Device not found' }
    }
    await dlna.setVolume(devices[deviceIndex], volume)
    return { success: true }
  } catch (e) {
    logError('DLNA: setVolume error: ' + e.message)
    return { success: false, error: e.message }
  }
})
}

module.exports = { registerDlnaHandlers }
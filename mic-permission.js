const statusEl = document.getElementById('status');
const grantBtn = document.getElementById('grant');

function setStatus(msg, cls = '') {
  if (!statusEl) return;
  statusEl.textContent = msg;
  statusEl.className = cls;
}

async function requestMic() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach((t) => t.stop());
    setStatus('✓ 麥克風已啟用！此分頁將自動關閉，您現在可以在側邊欄使用語音輸入。', 'ok');
    try {
      chrome.runtime.sendMessage({ type: 'MIC_PERMISSION_GRANTED' });
    } catch (_) {}
    setTimeout(() => {
      try { window.close(); } catch (_) {}
    }, 1400);
  } catch (err) {
    const name = err?.name || '';
    if (name === 'NotAllowedError') {
      setStatus('權限已被封鎖。請點擊網址列左側的鎖頭／麥克風圖示，允許麥克風存取後再按一次按鈕。', 'err');
    } else {
      setStatus('找不到可用的麥克風裝置，請確認耳機或麥克風已連接後重試。', 'err');
    }
  }
}

grantBtn?.addEventListener('click', () => { void requestMic(); });
void requestMic();

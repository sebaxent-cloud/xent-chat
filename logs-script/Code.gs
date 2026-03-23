var NOTIFY_EMAIL = "hola@xent.com.ar";

function doPost(e) {
  try {
    var data = JSON.parse(e.postData.contents);
    return processData(data);
  } catch (err) {
    return ContentService.createTextOutput(JSON.stringify({status: "error", message: err.toString()}))
      .setMimeType(ContentService.MimeType.JSON);
  }
}

function doGet(e) {
  // Si tiene parametro "data", procesar como log
  if (e && e.parameter && e.parameter.data) {
    try {
      var data = JSON.parse(e.parameter.data);
      return processData(data);
    } catch (err) {
      return ContentService.createTextOutput(JSON.stringify({status: "error", message: err.toString()}))
        .setMimeType(ContentService.MimeType.JSON);
    }
  }
  return ContentService.createTextOutput("Chat IA - Xent Logs Service is running.");
}

function processData(data) {
  var sheet = getLogSheet();

  sheet.appendRow([
    new Date(),
    data.sessionId || "N/A",
    data.role || "unknown",
    data.content || "",
    data.leadContact || ""
  ]);

  // Si hay un lead, enviar notificacion por email
  if (data.leadContact && data.leadContact.length > 0) {
    sendLeadEmail(data.leadContact, data.sessionId, data.content);
  }

  return ContentService.createTextOutput(JSON.stringify({status: "success"}))
    .setMimeType(ContentService.MimeType.JSON);
}

/**
 * Envia email de notificacion cuando Xen captura un lead
 */
function sendLeadEmail(contact, sessionId, lastMessage) {
  try {
    // Buscar historial de la conversacion en el sheet
    var sheet = getLogSheet();
    var data = sheet.getDataRange().getValues();
    var chatHistory = [];

    for (var i = data.length - 1; i >= 1; i--) {
      if (data[i][1] === sessionId) {
        chatHistory.unshift({
          timestamp: data[i][0],
          role: data[i][2],
          content: data[i][3]
        });
      }
      // No buscar mas de 50 filas atras
      if (data.length - i > 50) break;
    }

    var chatHtml = chatHistory.map(function(msg) {
      var label = msg.role === 'user' ? 'Visitante' : 'Xen';
      var color = msg.role === 'user' ? '#3483FA' : '#6b7280';
      return '<p style="margin:4px 0;"><strong style="color:' + color + ';">' + label + ':</strong> ' + escapeHtml(msg.content) + '</p>';
    }).join('');

    var html = '<div style="font-family:Inter,sans-serif;max-width:600px;padding:20px;">' +
      '<h2 style="color:#3483FA;margin-bottom:4px;">Nuevo Lead capturado por Xen</h2>' +
      '<p style="color:#6b7280;margin-top:0;">Asistente Virtual - Xent</p>' +
      '<hr style="border-color:#e5e7eb;">' +
      '<p><strong>Contacto:</strong> ' + escapeHtml(contact) + '</p>' +
      '<p><strong>Session:</strong> ' + escapeHtml(sessionId) + '</p>' +
      '<p><strong>Fecha:</strong> ' + new Date().toLocaleString('es-AR') + '</p>' +
      '<hr style="border-color:#e5e7eb;">' +
      '<h3 style="color:#1e293b;">Conversacion completa:</h3>' +
      '<div style="background:#f9fafb;padding:15px;border-radius:8px;border-left:4px solid #3483FA;">' +
      chatHtml +
      '</div>' +
      '</div>';

    MailApp.sendEmail({
      to: NOTIFY_EMAIL,
      subject: "NUEVO LEAD desde Xen: " + contact,
      htmlBody: html
    });
  } catch (err) {
    console.error("Error enviando email de lead: " + err.toString());
  }
}

function escapeHtml(text) {
  if (!text) return '';
  return text.toString()
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Busca u obtiene la hoja de calculo en la carpeta de Google Drive
 * IMPORTANTE: Actualizar folderId con la carpeta de Google Drive de Xent
 */
function getLogSheet() {
  var folderId = "TU_FOLDER_ID_DE_GOOGLE_DRIVE"; // TODO: Reemplazar con el ID de la carpeta en Google Drive
  var fileName = "Chat IA - Xent Logs";
  var folder = DriveApp.getFolderById(folderId);
  var files = folder.getFilesByName(fileName);
  var ss;

  if (files.hasNext()) {
    ss = SpreadsheetApp.open(files.next());
  } else {
    ss = SpreadsheetApp.create(fileName);
    var file = DriveApp.getFileById(ss.getId());
    folder.addFile(file);
    DriveApp.getRootFolder().removeFile(file);

    var sheet = ss.getSheets()[0];
    sheet.appendRow(["Timestamp", "SessionID", "Role", "Content", "LeadContact"]);
    sheet.getRange(1, 1, 1, 5).setBackground("#3483FA").setFontColor("#ffffff").setFontWeight("bold");
    sheet.setFrozenRows(1);
    sheet.setColumnWidth(1, 180);
    sheet.setColumnWidth(2, 200);
    sheet.setColumnWidth(3, 100);
    sheet.setColumnWidth(4, 500);
    sheet.setColumnWidth(5, 200);
  }

  return ss.getSheets()[0];
}

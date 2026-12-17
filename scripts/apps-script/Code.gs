/**
 * 홈페이지 콘텐츠 시트용 Apps Script
 * (구글 시트 → 확장 프로그램 → Apps Script 에 이 파일 내용을 그대로 붙여 넣습니다)
 *
 * 하는 일
 *  1. 시트를 고치거나 폼 응답이 들어오면, 수정이 5분 동안 멈춘 뒤 사이트 배포를 시작합니다.
 *     (GitHub의 "매시간" 예약 배포는 몇 시간씩 밀리는 일이 잦아서, 이쪽이 주 경로입니다.)
 *  2. 시트 위쪽 메뉴 "홈페이지 → 지금 사이트에 반영"으로 바로 배포할 수 있습니다.
 *  3. 배포 때 생긴 입력 경고(날짜 형식 오류, 없는 이미지 등)를 "점검 결과" 탭에 보여 주고,
 *     NOTIFY_EMAIL을 적어 두면 새 경고가 생길 때 메일로 알려 줍니다.
 *
 * 설정 (처음 한 번) — 자세한 순서는 저장소의 docs/EASY_MANAGEMENT.md 5번
 *  - 프로젝트 설정(⚙️) → 스크립트 속성
 *      GH_TOKEN      (필수) GitHub fine-grained token, 권한 Actions: Read and write
 *      NOTIFY_EMAIL  (선택) 경고 메일을 받을 주소. 여러 명이면 쉼표로 구분
 *  - 시트를 새로고침 → 메뉴 "홈페이지 → 자동 실행 설정 (처음 한 번)" 실행 → 권한 허용
 */

var REPO = "idlearning/idlearning.github.io";
var WORKFLOW = "deploy.yml";
var BRANCH = "main";
var SITE_URL = "https://idlearning.org";
var REPORT_SHEET = "점검 결과";
var QUIET_MINUTES = 5; // 마지막 수정 후 이만큼 조용해지면 배포 (연속 수정은 한 번에 묶음)

var props = PropertiesService.getScriptProperties();

/** 시트를 열 때 "홈페이지" 메뉴를 붙입니다. */
function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu("홈페이지")
    .addItem("지금 사이트에 반영", "deployNow")
    .addItem("점검 결과 새로고침", "refreshReport")
    .addSeparator()
    .addItem("자동 실행 설정 (처음 한 번)", "setup")
    .addToUi();
}

/** 트리거를 (다시) 만듭니다. 여러 번 실행해도 중복되지 않습니다. */
function setup() {
  var ui = SpreadsheetApp.getUi();
  if (!props.getProperty("GH_TOKEN")) {
    ui.alert("스크립트 속성에 GH_TOKEN이 없습니다. 프로젝트 설정(⚙️) → 스크립트 속성에서 먼저 추가해 주세요.");
    return;
  }
  var ss = SpreadsheetApp.getActive();
  ScriptApp.getProjectTriggers().forEach(function (t) {
    ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger("markChanged").forSpreadsheet(ss).onEdit().create();
  ScriptApp.newTrigger("markChanged").forSpreadsheet(ss).onFormSubmit().create();
  ScriptApp.newTrigger("tick").timeBased().everyMinutes(10).create();
  refreshReport();
  ui.alert(
    "설정 완료",
    "이제 시트를 고치거나 폼 응답이 들어오면 10~15분 안에 사이트에 반영됩니다.\n" +
      "입력 경고는 \"" + REPORT_SHEET + "\" 탭에서 볼 수 있습니다.",
    ui.ButtonSet.OK
  );
}

/** 시트 수정·폼 제출 시: 바뀐 시각만 기록합니다 (배포는 tick이 묶어서 함). */
function markChanged(e) {
  if (e && e.range && e.range.getSheet().getName() === REPORT_SHEET) return;
  props.setProperty("CHANGED_AT", String(Date.now()));
}

/** 10분마다: 수정이 멈췄으면 배포하고, 점검 결과를 새로 고칩니다. */
function tick() {
  var changedAt = props.getProperty("CHANGED_AT");
  if (changedAt && Date.now() - Number(changedAt) >= QUIET_MINUTES * 60 * 1000) {
    if (dispatchDeploy_()) {
      // 그 사이 새 수정이 없었을 때만 지웁니다 (있으면 다음 tick에 한 번 더 배포).
      if (props.getProperty("CHANGED_AT") === changedAt) props.deleteProperty("CHANGED_AT");
    }
  }
  refreshReport();
}

/** 메뉴: 지금 바로 배포합니다. */
function deployNow() {
  var ok = dispatchDeploy_();
  if (ok) {
    props.deleteProperty("CHANGED_AT");
    SpreadsheetApp.getActive().toast("배포를 시작했습니다. 3~5분 뒤 사이트에 반영됩니다.", "홈페이지", 8);
  } else {
    SpreadsheetApp.getUi().alert(
      "배포를 시작하지 못했습니다. GH_TOKEN이 맞는지, 만료되지 않았는지 확인해 주세요. (자세한 내용: 확장 프로그램 → Apps Script → 실행 로그)"
    );
  }
}

/** GitHub Actions의 배포 workflow를 실행합니다. 성공하면 true. */
function dispatchDeploy_() {
  var token = props.getProperty("GH_TOKEN");
  if (!token) {
    console.warn("GH_TOKEN이 없습니다.");
    return false;
  }
  var res = UrlFetchApp.fetch(
    "https://api.github.com/repos/" + REPO + "/actions/workflows/" + WORKFLOW + "/dispatches",
    {
      method: "post",
      contentType: "application/json",
      headers: { Authorization: "Bearer " + token, Accept: "application/vnd.github+json" },
      payload: JSON.stringify({ ref: BRANCH }),
      muteHttpExceptions: true,
    }
  );
  var code = res.getResponseCode();
  if (code !== 204) console.warn("배포 요청 실패: HTTP " + code + " " + res.getContentText());
  return code === 204;
}

/** 사이트의 /sync-report.json을 읽어 "점검 결과" 탭에 쓰고, 새 경고가 있으면 메일을 보냅니다. */
function refreshReport() {
  var ss = SpreadsheetApp.getActive();
  var sheet = ss.getSheetByName(REPORT_SHEET) || ss.insertSheet(REPORT_SHEET);
  var res = UrlFetchApp.fetch(SITE_URL + "/sync-report.json?t=" + Date.now(), {
    muteHttpExceptions: true,
  });
  if (res.getResponseCode() !== 200) {
    sheet.clear();
    sheet.getRange(1, 1).setValue("아직 점검 결과가 없습니다. 다음 배포가 끝나면 생깁니다.");
    return;
  }
  var report = JSON.parse(res.getContentText());
  var tz = ss.getSpreadsheetTimeZone();
  var when = Utilities.formatDate(new Date(report.generatedAt), tz, "yyyy-MM-dd HH:mm");

  var rows = [["마지막 배포 점검", when], ["", ""], ["데이터", "상태"]];
  report.datasets.forEach(function (d) {
    rows.push([d.name, (d.ok ? "정상 반영 · " : "읽기 실패, 직전 내용 유지 · ") + d.rows + "개"]);
  });
  rows.push(["", ""]);
  rows.push(["경고 (" + report.warnings.length + "건)", "내용 — 시트를 고치면 다음 배포 후 사라집니다"]);
  if (report.warnings.length === 0) rows.push(["", "경고 없음 ✅"]);
  report.warnings.forEach(function (w) {
    rows.push([w.dataset, w.message]);
  });

  sheet.clear();
  sheet.getRange(1, 1, rows.length, 2).setValues(rows);
  sheet.getRange(1, 1, rows.length, 1).setFontWeight("bold");
  sheet.setColumnWidth(1, 160);
  sheet.setColumnWidth(2, 900);
  sheet.getRange(1, 2, rows.length, 1).setWrap(true);

  notify_(report, when);
}

/** 경고 목록이 지난번 메일과 다를 때만 메일을 보냅니다. */
function notify_(report, when) {
  var to = props.getProperty("NOTIFY_EMAIL");
  var key = Utilities.base64Encode(
    Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, JSON.stringify(report.warnings))
  );
  if (props.getProperty("LAST_NOTIFIED") === key) return;
  props.setProperty("LAST_NOTIFIED", key);
  if (!to || report.warnings.length === 0) return;
  var body =
    "홈페이지 배포(" + when + ") 때 시트 입력에서 확인이 필요한 항목이 " +
    report.warnings.length + "건 있습니다.\n\n" +
    report.warnings
      .map(function (w) {
        return "• [" + w.dataset + "] " + w.message;
      })
      .join("\n") +
    "\n\n시트의 \"" + REPORT_SHEET + "\" 탭에서도 볼 수 있습니다: " +
    SpreadsheetApp.getActive().getUrl();
  MailApp.sendEmail(to, "[홈페이지] 시트 입력 확인 필요 (" + report.warnings.length + "건)", body);
}

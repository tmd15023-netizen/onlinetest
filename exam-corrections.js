// Verified against KPC's 2025-03-05 AI-POT level 2 sample PDFs.
const REVISION = "kpc-level2-20261130-v1";
const EXAM_IDS = ["exam-mu9ixprp-5d9605", "exam-mu9kxomj-037439"];
const LABELS = [..."①②③④⑤⑥⑦⑧⑨⑩⑪⑫"];

function correctQuestions(exam) {
  const form = EXAM_IDS.indexOf(exam.id);
  if (form < 0 || !/2급/.test(exam.title) || exam.questions?.length !== 40) {
    throw new Error("검수한 2급 A/B형 40문항 시험만 수정할 수 있습니다.");
  }
  const questions = JSON.parse(JSON.stringify(exam.questions));
  const changed = [];
  function patch(no, expected, values) {
    const item = questions[no - 1];
    if (!expected.test(item.q)) throw new Error(`${no}번 문항이 검수한 내용과 다릅니다. 적용을 중단합니다.`);
    Object.assign(item, values);
    changed.push(no);
  }
  function choices(no, expected, values) {
    patch(no, expected, { choices: values, choiceLabels: LABELS.slice(0, values.length),
      choiceImages: values.map(() => []), answer: 3, multi: false });
  }
  if (form === 0) {
    choices(13, /창의성을 제어/, ["Top-p", "Writing Style", "Beam Width", "Temperature", "model", "messages", "stop", "n", "presence_penalty", "best_of", "logprobs", "logit_bias"]);
    patch(20, /스테이블 디퓨전에서 설정한 값/, { explain: "공식 정답은 ③입니다. Batch size가 4이므로 한 번에 4개의 이미지를 생성한 사실을 확인할 수 있습니다. Width 540, Height 960이므로 크기는 가로 540 × 세로 960입니다. Seed -1은 무작위 시드를 뜻하지만, 모든 실행에서 결과가 반드시 다르다는 보장은 아닙니다." });
    patch(22, /AIPRM을 사용하여 프롬프트를 연계/, { q: "다음은 크롬 브라우저의 확장 프로그램인 AIPRM을 사용하여 프롬프트를 연계하는 화면이다. 아래 결과를 생성하기 위한 Writing Style ㉠을 고르시오." });
    patch(25, /단축 메뉴 명령/, { q: "다음 프롬프트는 챗GPT에 단축 메뉴 명령을 학습시키는 방법으로, 프롬프트 (㉠)에 들어갈 내용으로 옳은 것을 고르시오." });
    patch(27, /학습 데이터에 포함된 저작권/, { explain: "공식 샘플문제의 정답은 ④입니다. 다만 공공데이터포털에 등록되었다는 이유만으로 모든 이용이 무조건 허용되는 것은 아닙니다. 실제 활용 시 해당 데이터의 이용허락 범위, 출처 표시 조건과 제3자 권리를 확인해야 합니다." });
    patch(35, /공통으로 들어갈/, { answer: "미세조정, 파인튜닝, FINE-TUNING" });
  } else {
    const gan = questions[5];
    if (!/보기에서 설명/.test(gan.q) || !gan.choices?.some(value => /GAN/.test(value))) throw new Error("B형 6번 문항을 확인해 주세요.");
    patch(6, /보기에서 설명/, { choices: gan.choices.map(value => value.replace("생산적 적대 신경망", "생성적 적대 신경망")) });
    choices(10, /특정 대상을 제외/, ["--out", "--exclude", "--delete", "--no", "--ar", "--import", "--export", "--exception", "--stop", "--seed", "--repeat", "--define"]);
    patch(32, /저해상도 이미지를 고해상도로/, { explain: "업스케일링은 이미지의 해상도를 높이는 기술입니다. 모델에 따라 세부 정보를 보완할 수 있으나 원본에 없는 내용을 추정할 수 있습니다. 미드저니 V5 이후 U1~U4는 그리드에서 이미지를 분리하는 버튼이며, 실제 확대는 별도의 Upscale 기능을 사용합니다." });
    patch(33, /보기에서 설명/, { answer: "달리, DALL-E, DALL·E" });
    // Muti-modal is a literal accepted spelling in the official PDF.
    patch(34, /보기에서 설명/, { answer: "멀티모달, 멀티 모달, 멀티모달 프롬프트, Multi-modal Prompt, Muti-modal, Multi-modal" });
  }
  return { questions, changed };
}

module.exports = { REVISION, EXAM_IDS, correctQuestions };

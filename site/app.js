const cases = {
  maker: {
    category: 'PRODUCT NOTES · SAMPLE', brand: 'Little Fern Workshop',
    question: '“Is the planter safe to leave outside, and how long does delivery take?”',
    facts: [
      ['Material', 'Wheel-thrown stoneware, finished with a food-safe glaze.', 'Maker notes · Product care'],
      ['Outdoor use', 'Suitable for covered outdoor areas. Bring indoors during frost.', 'Care card · Line 2'],
      ['Delivery', 'Packed to order; dispatched within 3 business days in Australia.', 'Shop policy · Delivery'],
    ],
    answer: 'The stoneware planter is suitable for a covered outdoor area. We dispatch orders within 3 business days across Australia.',
    edit: 'Warm, concise, and clear about the covered-area guidance.',
  },
  studio: {
    category: 'PROJECT GUIDE · SAMPLE', brand: 'Morrow Lane Design',
    question: '“Can you redesign our whole site within a week, including the copy?”',
    facts: [
      ['Typical scope', 'A brand and web project begins with a short discovery and a written scope.', 'Studio guide · Process'],
      ['Timeline', 'Most website projects take 4–6 weeks after the scope is agreed.', 'Project FAQ · Timing'],
      ['Copywriting', 'Copy can be included when listed in the project scope.', 'Service menu · Add-ons'],
    ],
    answer: 'Our website projects usually take 4–6 weeks after we agree on scope. Copywriting can be included when it’s listed in the project plan. We’d be happy to talk through your timeline.',
    edit: 'Keep the boundary clear, then offer a helpful next step.',
  },
  coach: {
    category: 'SERVICE NOTES · SAMPLE', brand: 'Sunday Table Kitchen',
    question: '“Could you cater lunch for 18 next Saturday? One guest has a nut allergy.”',
    facts: [
      ['Group size', 'Catering menus are available for groups of 10–30 people.', 'Catering sheet · Groups'],
      ['Lead time', 'Please enquire at least 7 days before the event.', 'Booking policy · Notice'],
      ['Allergies', 'The kitchen handles nuts and cannot guarantee an allergen-free meal.', 'Allergen notice · Safety'],
    ],
    answer: 'Our catering menus serve groups of 10–30. For a nut allergy, please note that we handle nuts in the kitchen and can’t guarantee an allergen-free meal. Since your event is next Saturday, availability would need to be confirmed first.',
    edit: 'Be direct about the allergy limitation. Avoid implying the kitchen is safe for this guest.',
  },
};

const stepInfo = [
  ['01 / SOURCE MATERIAL', 'Start with the original note.', 'The workspace keeps the source intact so the response can be checked against what the business actually said.'],
  ['02 / REVIEW CANDIDATE FACTS', 'Check every detail before it counts.', 'Candidate facts stay reviewable beside the source. Confirm only what the business can stand behind.'],
  ['03 / CUSTOMER QUESTION', 'Answer from confirmed facts.', 'The draft uses only the reviewed details. If the source leaves a gap, the response says so.'],
  ['04 / HUMAN EDIT', 'Make it sound like you.', 'A person can shape tone and wording while keeping the facts and their limits intact.'],
];
const nextLabels = ['Review the facts', 'Draft the reply', 'Refine the wording', 'Start again'];
let selectedCase = 'maker';
let selectedStep = 0;
let currentDraft = '';
const $ = (id) => document.getElementById(id);

function render() {
  const item = cases[selectedCase];
  $('case-category').textContent = item.category;
  $('case-brand').textContent = item.brand;
  $('step-kicker').textContent = stepInfo[selectedStep][0];
  $('step-title').textContent = stepInfo[selectedStep][1];
  $('step-description').textContent = stepInfo[selectedStep][2];
  const card = $('step-card');

  if (selectedStep === 0) {
    card.innerHTML = `<span class="source-label">SOURCE · ${selectedCase === 'maker' ? 'CARE CARD + SHOP POLICY' : selectedCase === 'studio' ? 'PROJECT FAQ + SERVICE MENU' : 'CATERING SHEET + SAFETY NOTICE'}</span><p class="source-quote">${item.question}</p><div class="source-meta"><span>Sample customer enquiry</span><span>2 source notes attached</span></div>`;
  } else if (selectedStep === 1) {
    card.innerHTML = item.facts.map((fact, index) => `<label class="fact-row"><input type="checkbox" checked aria-label="Confirm ${fact[0]}"><span><strong>${fact[0]}:</strong> ${fact[1]}<em>Source matched · ${fact[2]}</em></span></label>`).join('') + '<span class="fact-source">✓ Three details reviewed against their source</span>';
  } else if (selectedStep === 2) {
    card.innerHTML = `<span class="reply-label">CUSTOMER ASKED</span><p class="question">${item.question}</p><span class="reply-label">DRAFT · GROUNDED IN CONFIRMED FACTS</span><p class="reply-copy">${item.answer.replace(/(covered outdoor area|3 business days|4–6 weeks|can’t guarantee an allergen-free meal)/g, '<strong>$1</strong>')}</p><div class="answer-meta"><span>✓</span> Uses 3 confirmed facts · No missing details invented</div>`;
  } else {
    const draft = currentDraft || item.answer;
    card.innerHTML = `<span class="reply-label">YOUR EDITABLE CUSTOMER REPLY</span><textarea class="edit-input" id="draft-editor" aria-label="Edit the customer reply">${draft}</textarea><label class="edit-label" for="edit-guidance">EDITOR NOTE</label><div class="question">${item.edit}</div><div class="answer-meta"><span>✓</span> Wording can change; confirmed facts remain traceable</div>`;
    $('draft-editor').addEventListener('input', (event) => { currentDraft = event.target.value; });
  }

  document.querySelectorAll('.journey-step').forEach((button, index) => {
    button.classList.toggle('current', index === selectedStep);
    button.classList.toggle('done', index < selectedStep);
    button.setAttribute('aria-current', index === selectedStep ? 'step' : 'false');
  });
  $('prev-step').disabled = selectedStep === 0;
  $('next-step').innerHTML = `${nextLabels[selectedStep]} <span>→</span>`;
  $('next-step').setAttribute('aria-label', nextLabels[selectedStep]);
}

document.querySelectorAll('.case-tab').forEach((button) => {
  button.addEventListener('click', () => {
    selectedCase = button.dataset.case;
    selectedStep = 0;
    currentDraft = '';
    document.querySelectorAll('.case-tab').forEach((tab) => {
      const active = tab === button;
      tab.classList.toggle('active', active);
      tab.setAttribute('aria-selected', String(active));
    });
    render();
  });
});
document.querySelectorAll('.journey-step').forEach((button) => {
  button.addEventListener('click', () => { selectedStep = Number(button.dataset.step); render(); });
});
$('prev-step').addEventListener('click', () => { selectedStep = Math.max(0, selectedStep - 1); render(); });
$('next-step').addEventListener('click', () => {
  if (selectedStep === 3) { selectedStep = 0; currentDraft = ''; }
  else selectedStep += 1;
  render();
});
render();

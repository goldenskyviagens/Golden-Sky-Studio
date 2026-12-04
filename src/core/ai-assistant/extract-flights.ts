// Extração de dados de voo a partir de prints de tela (Skyscanner, Google
// Flights, consolidadores etc.) via IA. Roda no servidor — a chave da API
// da Anthropic nunca é exposta ao navegador (ver src/app/api/extract/route.ts).
// Prompt/schema preservados do gerador-cotacao.jsx original; generalizável
// para outros tipos de produto no futuro (spec seção 6.1).

export interface ImageBlockInput {
  mediaType: string;
  base64: string;
}

const EXTRACTION_PROMPT_TEMPLATE = (count: number, hoje: string) => `Você está lendo ${count} print(s) de tela de cotações de voos (Skyscanner, Google Flights, Iddas, consolidador, etc). Hoje é ${hoje}. As imagens podem ser a mesma cotação em partes, ida e volta separadas, ou trechos de uma viagem multi-destino. Extraia em JSON PURO, sem texto antes/depois, sem markdown, neste formato exato:

{
  "opcoes": [
    {
      "trechos": [
        {
          "label": "Ida" ou "Volta" ou "Trecho 2" etc,
          "data": "DD/MM/AAAA",
          "duracaoTotal": "duração total do trecho, ex: 7h10",
          "segmentos": [
            { "cia": "companhia aérea exatamente como aparece no print, ou vazio se não aparecer", "numeroVoo": "ex: G31687", "origemCidade": "nome da cidade de origem, NUNCA sigla IATA", "destino": "nome da cidade de destino, NUNCA sigla IATA", "origemAeroporto": "ex: JPA · Aeroporto Presidente Castro Pinto (IATA + nome do aeroporto, se visível na imagem)", "destinoAeroporto": "ex: GRU · Aeroporto Internacional de Guarulhos", "saida": "HH:MM", "chegada": "HH:MM", "duracaoVoo": "ex: 3h30" }
          ],
          "conexoes": [
            { "local": "cidade da conexão", "iata": "sigla IATA do aeroporto de conexão, ex: GRU", "duracao": "ex: 1h50" }
          ]
        }
      ],
      "precoPix": "valor numérico sem R$, ex: 2072.34"
    }
  ]
}

IMPORTANTE:
- "origemCidade" e "destino" devem ser SEMPRE o nome da cidade (ex: "João Pessoa", "São Paulo", "Foz do Iguaçu"), NUNCA a sigla do aeroporto (não use JPA, GRU, IGU etc).
- Cada trecho tem 1 "segmento" se for voo direto, ou 2+ segmentos se tiver conexão — nesse caso o número de "conexoes" é sempre (número de segmentos - 1), na ordem entre cada par de segmentos consecutivos, com o tempo de espera no aeroporto de conexão.
- Sempre inclua o número do voo de cada segmento quando visível na imagem.
- "cia": só preencha com a companhia que está ESCRITA ou com logo claramente visível naquele segmento no print. NUNCA deduza, chute ou complete a companhia pelo número do voo, pela rota ou por ser a mais comum — se não aparecer no print, deixe "cia" vazio.
- Para o campo "iata" de cada conexão, identifique o aeroporto exato onde a escala acontece (ex: São Paulo tem GRU e CGH, Rio de Janeiro tem GIG e SDU) — use o código IATA visível na imagem para não deixar ambíguo qual aeroporto da cidade é.
- Preste atenção especial quando a conexão envolve troca de aeroporto (o "destinoAeroporto" de um segmento é diferente do "origemAeroporto" do segmento seguinte, mesmo sendo a mesma cidade — ex: chega em CGH e o próximo voo sai de GRU). Extraia os códigos IATA de cada segmento exatamente como aparecem na imagem, sem igualar os dois só porque é a mesma cidade — essa informação é crítica pro cliente.
- Quando o print mostra a conexão só pelo código IATA (ex: "Conexão · CNF"), sem nome de cidade, identifique a cidade REAL daquele aeroporto (ex: CNF = Belo Horizonte/Confins, CGH e GRU = São Paulo, GIG e SDU = Rio de Janeiro, VCP = Campinas, BSB = Brasília). NUNCA chute uma cidade parecida ou aleatória. Essa cidade é o "destino" do segmento anterior, a "origemCidade" do segmento seguinte e o "local" da conexão. Se não tiver certeza de qual cidade o código representa, escreva o próprio código IATA no lugar do nome em vez de inventar.
- Se o print mostra só a saída da origem, a conexão (com tempo de espera) e a chegada final — sem horário de chegada/saída na cidade de conexão — deixe esses horários vazios; nunca invente.
- Quando 2+ imagens mostrarem voos de rotas diferentes que formam uma viagem contínua (ex: uma imagem "Recife → Guarulhos" e outra "Guarulhos → Monterrey", mesma direção ida/volta) NÃO tente uni-los num trecho só nem calcular a conexão entre eles — isso é feito depois, automaticamente, por código. Só extraia cada trecho exatamente como aparece na imagem, com o "label" certo ("Ida"/"Volta") e a data certa; se o mesmo rótulo aparecer em mais de uma imagem (ex: 2 imagens com "Ida"), pode devolver os 2 trechos "Ida" separados, sem se preocupar em juntá-los.
- Só crie mais de uma entrada em "opcoes" quando as imagens mostrarem preços/rotas ALTERNATIVOS comparáveis pra mesma viagem (ex: 2 cotações diferentes pra ida e volta entre as mesmas cidades) — nunca porque os trechos vieram de imagens diferentes. Trechos complementares de uma mesma viagem (mesmo com o mesmo rótulo repetido) sempre ficam numa única opção.
- Datas sempre com ano. Se o ano não aparecer visível na imagem (comum em datas tipo "qui., 15 de out."), use a data de hoje informada acima pra descobrir o ano certo: pegue o próximo dia/mês igual a esse a partir de hoje (se ainda não passou esse ano, é o ano atual; se já passou, é o ano que vem). NUNCA use um ano passado (tipo 2020, 2023) só porque não apareceu na imagem — cotação de voo é sempre pra data futura.
- Se não tiver certeza de um campo, deixe vazio. Responda SOMENTE com o JSON.`;

export async function extractFlightsFromImages(images: ImageBlockInput[]) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    throw new Error("ANTHROPIC_API_KEY não configurada no servidor.");
  }

  const imageBlocks = images.map((img) => ({
    type: "image" as const,
    source: { type: "base64" as const, media_type: img.mediaType, data: img.base64 },
  }));

  // O modelo não sabe a data de hoje sozinho — sem isso, quando a imagem não
  // mostra o ano, ele chuta um ano da época do treinamento (ex: 2020) em vez
  // do ano certo pra uma cotação futura.
  const hoje = new Date().toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit", year: "numeric", timeZone: "America/Sao_Paulo" });

  const response = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: "claude-sonnet-4-6",
      max_tokens: 4096,
      messages: [{ role: "user", content: [...imageBlocks, { type: "text", text: EXTRACTION_PROMPT_TEMPLATE(images.length, hoje) }] }],
    }),
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Anthropic API error (${response.status}): ${errText}`);
  }

  const data = await response.json();
  const textBlock = (data.content || []).find((b: { type: string }) => b.type === "text");
  if (!textBlock) throw new Error("sem resposta de texto");
  const clean = textBlock.text
    .trim()
    .replace(/^```json/i, "")
    .replace(/^```/, "")
    .replace(/```$/, "")
    .trim();
  return JSON.parse(clean);
}

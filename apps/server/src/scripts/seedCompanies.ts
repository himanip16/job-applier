/**
 * Seed the companies table from the one-time company lists.
 *
 * Idempotent: every row is upserted on (source, handle), so a second run
 * leaves the table exactly as the first did. After it has run, nothing in the
 * app reads the JSON lists - search, lead ranking and company lookup all go
 * through the database.
 *
 *   pnpm --filter @ja/server seed:companies          # load the lists
 *   pnpm --filter @ja/server seed:companies verify   # ...then verify careers pages
 *
 * It merges what used to be three scripts:
 *
 *  - add_companies_50lpa.ts: companies_50lpa.json, the curated best-paying
 *    employers with their tier, pay band and the source each was probed and
 *    verified against. Kept as written - several handles resolve to unrelated
 *    firms with the same name, so they cannot be re-guessed.
 *  - add_companies.ts: a hand-built list with an ATS mapping, for companies
 *    the curated list does not cover.
 *  - addDomainCompanies.ts: companies_domains.json (inlined below; the file
 *    itself is gone). Each domain is probed against the four board APIs and
 *    whatever does not resolve becomes a careers-page row pointing at
 *    /careers, /jobs or the homepage, with officialDomain set so employer
 *    discovery can still upgrade it later.
 *
 * The curated list is loaded first, because the domain pass skips what it
 * already covers.
 */
import { readFileSync } from 'node:fs';
import { prisma } from '../lib/db.js';
import { getJson } from '../discovery/sources/http.js';
import { normalizeName } from '../discovery/companySearch.js';
import { verifyEmployer } from '../discovery/employerDiscovery.js';

type CuratedRow = {
  company: string;
  domain: string;
  source: string;
  handle: string;
  tier: string;
  sde2_ctc_lpa: string;
  needsAdapter?: boolean;
};

const CURATED_URL = new URL('../../../../companies_50lpa.json', import.meta.url);

const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36';

// ---------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------

/** The hand-built list from add_companies.ts. */
const HAND_COMPANIES: { company: string; domain: string; job_links: string[] }[] = [
  {
    "company": "Apple",
    "domain": "apple.com",
    "job_links": []
  },
  {
    "company": "Kredivo Group",
    "domain": "kredivo.com",
    "job_links": []
  },
  {
    "company": "Amazon",
    "domain": "amazon.com",
    "job_links": []
  },
  {
    "company": "Menlo Security",
    "domain": "menlosecurity.com",
    "job_links": []
  },
  {
    "company": "Cvent",
    "domain": "cvent.com",
    "job_links": []
  },
  {
    "company": "Dezerv",
    "domain": "dezerv.in",
    "job_links": []
  },
  {
    "company": "Swish",
    "domain": "swish.in",
    "job_links": []
  },
  {
    "company": "Suki",
    "domain": "suki.ai",
    "job_links": []
  },
  {
    "company": "Sigmoid",
    "domain": "sigmoid.com",
    "job_links": []
  },
  {
    "company": "AiPrise",
    "domain": "aiprise.com",
    "job_links": []
  },
  {
    "company": "Broccoli AI",
    "domain": "broccoli.ai",
    "job_links": []
  },
  {
    "company": "Zinier",
    "domain": "zinier.com",
    "job_links": []
  },
  {
    "company": "aion",
    "domain": "aion.xyz",
    "job_links": []
  },
  {
    "company": "Blitz",
    "domain": "growblitz.com",
    "job_links": []
  },
  {
    "company": "SolarWinds",
    "domain": "solarwinds.com",
    "job_links": []
  },
  {
    "company": "Uber",
    "domain": "uber.com",
    "job_links": [
      "https://www.uber.com/careers/list/"
    ]
  },
  {
    "company": "Deliveroo",
    "domain": "deliveroo.com",
    "job_links": [
      "https://careers.deliveroo.co.uk/"
    ]
  },
  {
    "company": "DocuSign",
    "domain": "docusign.com",
    "job_links": [
      "https://careers.docusign.com/careers-home/jobs/29553?lang=en-us&previousLocale=en-US",
      "https://careers.docusign.com/careers-home/jobs/29590?lang=en-us&previousLocale=en-US"
    ]
  },
  {
    "company": "Booking.com",
    "domain": "booking.com",
    "job_links": [
      "https://jobs.booking.com/booking/jobs/26708?lang=en-us",
      "https://jobs.booking.com/booking/jobs/29053?lang=en-us"
    ]
  },
  {
    "company": "Adyen",
    "domain": "adyen.com",
    "job_links": [
      "https://careers.adyen.com/vacancies/6761873-java-software-engineer-cx?locale=en",
      "https://careers.adyen.com/vacancies/7369512-java-software-engineer-payments?locale=en"
    ]
  },
  {
    "company": "Wise",
    "domain": "wise.com",
    "job_links": [
      "https://wise.jobs/"
    ]
  },
  {
    "company": "Spotify",
    "domain": "spotify.com",
    "job_links": [
      "https://www.lifeatspotify.com/jobs/senior-backend-engineer-podcast",
      "https://www.lifeatspotify.com/jobs/senior-backend-engineer-subscriptions"
    ]
  },
  {
    "company": "Zalando",
    "domain": "zalando.com",
    "job_links": [
      "https://jobs.zalando.com/"
    ]
  },
  {
    "company": "Proofpoint",
    "domain": "proofpoint.com",
    "job_links": [
      "https://proofpoint.wd5.myworkdayjobs.com/proofpointcareers/job/India/Sr-Software-Engineer_R14235"
    ]
  },
  {
    "company": "Zomato",
    "domain": "zomato.com",
    "job_links": []
  },
  {
    "company": "Adobe",
    "domain": "adobe.com",
    "job_links": [
      "https://careers.adobe.com/us/en/job/R170239/Computer-Scientist-2-Full-Stack",
      "https://careers.adobe.com/us/en/job/R170358/Computer-Scientist-2",
      "https://careers.adobe.com/us/en/job/R171037/Software-Development-Engineer"
    ]
  },
  {
    "company": "Intuit",
    "domain": "intuit.com",
    "job_links": [
      "https://jobs.intuit.com/job/bengaluru/ck-senior-software-engineer/27595/99834291648?cid=seo_google"
    ]
  },
  {
    "company": "Klarna",
    "domain": "klarna.com",
    "job_links": [
      "https://www.klarna.com/careers/"
    ]
  },
  {
    "company": "Revolut",
    "domain": "revolut.com",
    "job_links": [
      "https://www.revolut.com/careers/"
    ]
  },
  {
    "company": "Rubrik",
    "domain": "rubrik.com",
    "job_links": [
      "https://www.rubrik.com/company/careers/departments/job.8121053.1929?reqId=INSW11244"
    ]
  },
  {
    "company": "Rippling",
    "domain": "rippling.com",
    "job_links": [
      "https://ats.rippling.com/rippling/jobs/c27bb856-8044-4253-a1e2-948ee96fd760",
      "https://ats.rippling.com/rippling/jobs/a91be8b6-be18-4fad-9738-5b5f40bd14f4",
      "https://ats.rippling.com/rippling/jobs/68688777-396b-42db-a7dd-e4c8d19e747c",
      "https://ats.rippling.com/rippling/jobs/266cf368-4d6b-4317-a911-76b9219ae28e"
    ]
  },
  {
    "company": "Mollie",
    "domain": "mollie.com",
    "job_links": [
      "https://www.mollie.com/careers"
    ]
  },
  {
    "company": "Contentful",
    "domain": "contentful.com",
    "job_links": [
      "https://www.contentful.com/careers/"
    ]
  },
  {
    "company": "Personio",
    "domain": "personio.com",
    "job_links": [
      "https://www.personio.com/about-personio/careers/"
    ]
  },
  {
    "company": "Celonis",
    "domain": "celonis.com",
    "job_links": [
      "https://www.celonis.com/careers/"
    ]
  },
  {
    "company": "Bolt",
    "domain": "bolt.eu",
    "job_links": [
      "https://bolt.eu/en/careers/"
    ]
  },
  {
    "company": "SumUp",
    "domain": "sumup.com",
    "job_links": [
      "https://www.sumup.com/careers/"
    ]
  },
  {
    "company": "GoCardless",
    "domain": "gocardless.com",
    "job_links": [
      "https://gocardless.com/careers/"
    ]
  },
  {
    "company": "Checkout.com",
    "domain": "checkout.com",
    "job_links": [
      "https://www.checkout.com/careers"
    ]
  },
  {
    "company": "Rapyd",
    "domain": "rapyd.net",
    "job_links": [
      "https://www.rapyd.net/careers/"
    ]
  },
  {
    "company": "Ebury",
    "domain": "ebury.com",
    "job_links": [
      "https://www.ebury.com/careers/"
    ]
  },
  {
    "company": "Delivery Hero",
    "domain": "deliveryhero.com",
    "job_links": [
      "https://www.deliveryhero.com/careers/"
    ]
  },
  {
    "company": "Amazon",
    "domain": "amazon.com",
    "job_links": [
      "https://www.amazon.jobs/en/jobs/10523240/sde-ii-global-trade-level-5-global-trade-foundations",
      "https://www.amazon.jobs/en/jobs/10499456/software-development-engineer-ii-fintelligence-workplace",
      "https://www.amazon.jobs/en/jobs/10513792/software-development-engineer-ii-shiptech-analytics"
    ]
  },
  {
    "company": "Meta",
    "domain": "meta.com",
    "job_links": [
      "https://www.metacareers.com/"
    ]
  },
  {
    "company": "Google",
    "domain": "google.com",
    "job_links": [
      "https://www.google.com/about/careers/applications/jobs/results/131817929036440262-software-engineer-iii-infrastructure-google-cloud?q=%22Software%20Engineer%20III%22&location=India&hl=en-GB&target_level=MID",
      "https://www.google.com/about/careers/applications/jobs/results/111602324891148998-software-engineer-iii-payments?q=%22Software%20Engineer%20III%22&location=India&hl=en-GB&target_level=MID",
      "https://www.google.com/about/careers/applications/jobs/results/96981905538196166-software-engineer-iii-google-cloud?q=%22Software%20Engineer%20III%22&location=India&hl=en-GB&target_level=MID",
      "https://www.google.com/about/careers/applications/jobs/results/101212497425375942-software-engineer-iii-full-stack-google-cloud?q=%22Software%20Engineer%20III%22&location=India&hl=en-GB&target_level=MID",
      "https://www.google.com/about/careers/applications/jobs/results/118404496526058182-software-engineer-iii-full-stack?q=%22Software%20Engineer%20III%22&location=India&hl=en-GB&target_level=MID"
    ]
  },
  {
    "company": "Microsoft",
    "domain": "microsoft.com",
    "job_links": [
      "https://apply.careers.microsoft.com/careers?start=0&location=Bangalore&pid=1970393556978846",
      "https://apply.careers.microsoft.com/careers?start=0&location=Bangalore&pid=1970393556911611",
      "https://apply.careers.microsoft.com/careers?start=0&location=Bangalore&pid=1970393556978845",
      "https://apply.careers.microsoft.com/careers?start=0&location=Bangalore&pid=1970393556982368",
      "https://apply.careers.microsoft.com/careers?start=0&location=Bangalore&pid=1970393556876286"
    ]
  },
  {
    "company": "Apple",
    "domain": "apple.com",
    "job_links": [
      "https://jobs.apple.com/en-in/details/200675619-0321/software-development-engineer?team=SFTWR",
      "https://jobs.apple.com/en-in/details/200674285-1052/software-engineer-java?team=SFTWR",
      "https://jobs.apple.com/en-in/details/200677235-1052/software-engineer-distributed-systems?team=SFTWR"
    ]
  },
  {
    "company": "Netflix",
    "domain": "netflix.com",
    "job_links": [
      "https://jobs.netflix.com/"
    ]
  },
  {
    "company": "Stripe",
    "domain": "stripe.com",
    "job_links": [
      "https://stripe.com/jobs"
    ]
  },
  {
    "company": "Swiggy",
    "domain": "swiggy.com",
    "job_links": []
  },
  {
    "company": "Airbnb",
    "domain": "airbnb.com",
    "job_links": [
      "https://careers.airbnb.com/"
    ]
  },
  {
    "company": "Datadog",
    "domain": "datadoghq.com",
    "job_links": [
      "https://careers.datadoghq.com/",
      "https://careers.datadoghq.com/detail/7993551/?gh_jid=7993551"
    ]
  },
  {
    "company": "Cloudflare",
    "domain": "cloudflare.com",
    "job_links": [
      "https://www.cloudflare.com/careers/",
      "https://job-boards.greenhouse.io/cloudflare/jobs/8168623?gh_jid=8168623",
      "https://job-boards.greenhouse.io/cloudflare/jobs/8124227?gh_jid=8124227",
      "https://job-boards.greenhouse.io/cloudflare/jobs/8022909?gh_jid=8022909",
      "https://job-boards.greenhouse.io/cloudflare/jobs/8014902?gh_jid=8014902"
    ]
  },
  {
    "company": "GitLab",
    "domain": "gitlab.com",
    "job_links": [
      "https://about.gitlab.com/jobs/"
    ]
  },
  {
    "company": "GitHub",
    "domain": "github.com",
    "job_links": [
      "https://www.github.careers/"
    ]
  },
  {
    "company": "Groupon",
    "domain": "groupon.com",
    "job_links": [
      "https://job-boards.eu.greenhouse.io/groupon/jobs/4963940101"
    ]
  },
  {
    "company": "Atlassian",
    "domain": "atlassian.com",
    "job_links": [
      "https://www.atlassian.com/company/careers"
    ]
  },
  {
    "company": "Shopify",
    "domain": "shopify.com",
    "job_links": [
      "https://www.shopify.com/careers"
    ]
  },
  {
    "company": "Twilio",
    "domain": "twilio.com",
    "job_links": [
      "https://www.twilio.com/en-us/company/jobs"
    ]
  },
  {
    "company": "Okta",
    "domain": "okta.com",
    "job_links": [
      "https://www.okta.com/company/careers/business-technology/senior-software-engineer-5781654/"
    ]
  },
  {
    "company": "HubSpot",
    "domain": "hubspot.com",
    "job_links": [
      "https://www.hubspot.com/careers"
    ]
  },
  {
    "company": "Salesforce",
    "domain": "salesforce.com",
    "job_links": []
  },
  {
    "company": "ServiceNow",
    "domain": "servicenow.com",
    "job_links": [
      "https://careers.servicenow.com/jobs/744000144803914/senior-software-engineer-core-platform-moveworks/",
      "https://careers.servicenow.com/jobs/744000142603654/sr-software-engineer-cloud-platform-kubernetes-hyperscalers-distributed-systems/"
    ]
  },
  {
    "company": "Oracle",
    "domain": "oracle.com",
    "job_links": [
      "https://careers.oracle.com/en/sites/jobsearch/jobs/preview/336802/?location=India&locationId=300000000106947",
      "https://careers.oracle.com/en/sites/jobsearch/jobs/preview/337477/?keyword=Software+Engineering&location=India&locationId=300000000106947"
    ]
  },
  {
    "company": "SAP",
    "domain": "sap.com",
    "job_links": [
      "https://www.sap.com/about/careers.html"
    ]
  },
  {
    "company": "NVIDIA",
    "domain": "nvidia.com",
    "job_links": [
      "https://www.nvidia.com/en-us/about-nvidia/careers/"
    ]
  },
  {
    "company": "Qualcomm",
    "domain": "qualcomm.com",
    "job_links": [
      "https://www.qualcomm.com/company/careers"
    ]
  },
  {
    "company": "Intel",
    "domain": "intel.com",
    "job_links": [
      "https://jobs.intel.com/"
    ]
  },
  {
    "company": "Palantir",
    "domain": "palantir.com",
    "job_links": [
      "https://www.palantir.com/careers/"
    ]
  },
  {
    "company": "Databricks",
    "domain": "databricks.com",
    "job_links": [
      "https://www.databricks.com/company/careers"
    ]
  },
  {
    "company": "Snowflake",
    "domain": "snowflake.com",
    "job_links": [
      "https://careers.snowflake.com/"
    ]
  },
  {
    "company": "MongoDB",
    "domain": "mongodb.com",
    "job_links": [
      "https://www.mongodb.com/careers"
    ]
  },
  {
    "company": "Confluent",
    "domain": "confluent.io",
    "job_links": [
      "https://www.confluent.io/careers/"
    ]
  },
  {
    "company": "Elastic",
    "domain": "elastic.co",
    "job_links": [
      "https://www.elastic.co/about/careers"
    ]
  },
  {
    "company": "Grafana Labs",
    "domain": "grafana.com",
    "job_links": [
      "https://grafana.com/about/careers/"
    ]
  },
  {
    "company": "Snyk",
    "domain": "snyk.io",
    "job_links": [
      "https://snyk.io/careers/"
    ]
  },
  {
    "company": "Miro",
    "domain": "miro.com",
    "job_links": [
      "https://miro.com/careers/"
    ]
  },
  {
    "company": "Canva",
    "domain": "canva.com",
    "job_links": [
      "https://www.canva.com/careers/"
    ]
  },
  {
    "company": "Kula AI",
    "domain": "kula.ai",
    "job_links": [
      "https://careers.kula.ai/zamp-ai/34309"
    ]
  },
  {
    "company": "Replit",
    "domain": "replit.com",
    "job_links": [
      "https://replit.com/careers"
    ]
  },
  {
    "company": "Vercel",
    "domain": "vercel.com",
    "job_links": [
      "https://vercel.com/careers"
    ]
  },
  {
    "company": "Figma",
    "domain": "figma.com",
    "job_links": [
      "https://www.figma.com/careers/"
    ]
  },
  {
    "company": "Dropbox",
    "domain": "dropbox.com",
    "job_links": [
      "https://jobs.dropbox.com/"
    ]
  },
  {
    "company": "Box",
    "domain": "box.com",
    "job_links": [
      "https://www.box.com/en-us/careers"
    ]
  },
  {
    "company": "Zoom",
    "domain": "zoom.us",
    "job_links": [
      "https://careers.zoom.us/"
    ]
  },
  {
    "company": "Workday",
    "domain": "workday.com",
    "job_links": [
      "https://www.workday.com/en-us/company/careers.html"
    ]
  },
  {
    "company": "Deel",
    "domain": "deel.com",
    "job_links": [
      "https://www.deel.com/careers"
    ]
  },
  {
    "company": "Remote",
    "domain": "remote.com",
    "job_links": [
      "https://remote.com/careers"
    ]
  },
  {
    "company": "Ramp",
    "domain": "ramp.com",
    "job_links": [
      "https://ramp.com/careers"
    ]
  },
  {
    "company": "Brex",
    "domain": "brex.com",
    "job_links": [
      "https://www.brex.com/careers"
    ]
  },
  {
    "company": "Plaid",
    "domain": "plaid.com",
    "job_links": [
      "https://plaid.com/careers/"
    ]
  },
  {
    "company": "Chime",
    "domain": "chime.com",
    "job_links": [
      "https://www.chime.com/careers/"
    ]
  },
  {
    "company": "Coinbase",
    "domain": "coinbase.com",
    "job_links": [
      "https://www.coinbase.com/careers"
    ]
  },
  {
    "company": "Block",
    "domain": "block.xyz",
    "job_links": [
      "https://block.xyz/careers"
    ]
  },
  {
    "company": "Affirm",
    "domain": "affirm.com",
    "job_links": [
      "https://www.affirm.com/careers"
    ]
  },
  {
    "company": "N26",
    "domain": "n26.com",
    "job_links": [
      "https://n26.com/en-eu/careers"
    ]
  },
  {
    "company": "Trade Republic",
    "domain": "traderepublic.com",
    "job_links": [
      "https://traderepublic.com/en-de/careers"
    ]
  },
  {
    "company": "Scalable Capital",
    "domain": "scalable.capital",
    "job_links": [
      "https://de.scalable.capital/careers"
    ]
  },
  {
    "company": "SumUp",
    "domain": "sumup.com",
    "job_links": [
      "https://www.sumup.com/careers/"
    ]
  },
  {
    "company": "Back Market",
    "domain": "backmarket.com",
    "job_links": [
      "https://careers.backmarket.com/"
    ]
  },
  {
    "company": "Vinted",
    "domain": "vinted.com",
    "job_links": [
      "https://careers.vinted.com/"
    ]
  },
  {
    "company": "Pleo",
    "domain": "pleo.io",
    "job_links": [
      "https://www.pleo.io/en/careers"
    ]
  },
  {
    "company": "Catawiki",
    "domain": "catawiki.com",
    "job_links": [
      "https://careers.catawiki.com/"
    ]
  },
  {
    "company": "TomTom",
    "domain": "tomtom.com",
    "job_links": [
      "https://www.tomtom.com/careers/"
    ]
  },
  {
    "company": "ASML",
    "domain": "asml.com",
    "job_links": [
      "https://www.asml.com/en/careers"
    ]
  },
  {
    "company": "Booking Holdings",
    "domain": "bookingholdings.com",
    "job_links": [
      "https://www.bookingholdings.com/careers/"
    ]
  },
  {
    "company": "Expedia Group",
    "domain": "expediagroup.com",
    "job_links": [
      "https://careers.expediagroup.com/"
    ]
  },
  {
    "company": "eBay",
    "domain": "ebay.com",
    "job_links": [
      "https://jobs.ebayinc.com/"
    ]
  },
  {
    "company": "Wolt",
    "domain": "wolt.com",
    "job_links": [
      "https://careers.wolt.com/"
    ]
  },
  {
    "company": "Just Eat Takeaway",
    "domain": "justeattakeaway.com",
    "job_links": [
      "https://careers.justeattakeaway.com/"
    ]
  },
  {
    "company": "HelloFresh",
    "domain": "hellofreshgroup.com",
    "job_links": [
      "https://careers.hellofreshgroup.com/"
    ]
  },
  {
    "company": "GetYourGuide",
    "domain": "getyourguide.com",
    "job_links": [
      "https://www.getyourguide.careers/"
    ]
  },
  {
    "company": "Flink",
    "domain": "flink.com",
    "job_links": [
      "https://www.goflink.com/en/career/"
    ]
  },
  {
    "company": "Gorillas",
    "domain": "gorillas.io",
    "job_links": [
      "https://gorillas.io/en/careers/"
    ]
  },
  {
    "company": "Abnormal AI",
    "domain": "abnormalsecurity.com",
    "job_links": [
      "https://abnormal.ai/careers/jobs/7816911003?gh_jid=7816911003",
      "https://abnormal.ai/careers/jobs/7884804003?gh_jid=7884804003",
      "https://abnormal.ai/careers/jobs/7741028003?gh_jid=7741028003"
    ]
  },
  {
    "company": "PayPay",
    "domain": "paypay.ne.jp",
    "job_links": [
      "https://job-boards.greenhouse.io/pay2dc/jobs/4024283006"
    ]
  },
  {
    "company": "Glean",
    "domain": "glean.com",
    "job_links": []
  },
  {
    "company": "Novaex.ai",
    "domain": "novaex.ai",
    "job_links": []
  },
  {
    "company": "Fox Corporation",
    "domain": "foxcorp.com",
    "job_links": []
  },
  {
    "company": "Exotel",
    "domain": "exotel.com",
    "job_links": []
  },
  {
    "company": "Recro",
    "domain": "recro.io",
    "job_links": []
  },
  {
    "company": "Whitefield Careers",
    "domain": "whitefieldcareers.com",
    "job_links": []
  },
  {
    "company": "PayU",
    "domain": "payu.com",
    "job_links": []
  },
  {
    "company": "Rempact",
    "domain": "rempact.com",
    "job_links": []
  },
  {
    "company": "Weekday AI",
    "domain": "weekday.ai",
    "job_links": []
  },
  {
    "company": "Hiver",
    "domain": "hiver.com",
    "job_links": []
  },
  {
    "company": "Enterprise Bot",
    "domain": "enterprisebot.com",
    "job_links": []
  },
  {
    "company": "Mopid",
    "domain": "mopid.com",
    "job_links": []
  },
  {
    "company": "Black Duck",
    "domain": "blackduck.com",
    "job_links": []
  },
  {
    "company": "HDFC Bank",
    "domain": "hdfcbank.com",
    "job_links": []
  },
  {
    "company": "JioStar",
    "domain": "jiostar.com",
    "job_links": []
  },
  {
    "company": "PhonePe",
    "domain": "phonepe.com",
    "job_links": []
  }
];

/** Known ATS board mappings for the hand-built list. */
const COMPANY_ATS_MAPPING: Record<string, { source: string; handle: string }> = {
  // Greenhouse companies
  'cloudflare.com': { source: 'greenhouse', handle: 'cloudflare' },
  'groupon.com': { source: 'greenhouse', handle: 'groupon' },
  'paypay.ne.jp': { source: 'greenhouse', handle: 'pay2dc' },
  'aiprise.com': { source: 'greenhouse', handle: 'aiprise' },
  'stripe.com': { source: 'greenhouse', handle: 'stripe' },
  'airbnb.com': { source: 'greenhouse', handle: 'airbnb' },
  'datadoghq.com': { source: 'greenhouse', handle: 'datadog' },
  'shopify.com': { source: 'greenhouse', handle: 'shopify' },
  'doordash.com': { source: 'greenhouse', handle: 'doordash' },
  'n26.com': { source: 'greenhouse', handle: 'n26' },
  'wise.com': { source: 'greenhouse', handle: 'wise' },
  'revolut.com': { source: 'greenhouse', handle: 'revolut' },
  'kula.ai': { source: 'greenhouse', handle: 'kula' },
  'abnormalsecurity.com': { source: 'greenhouse', handle: 'abnormal' },
  'gitlab.com': { source: 'careers-page', handle: 'gitlab.com' },
  
  // Lever companies
  'uber.com': { source: 'lever', handle: 'uber' },
  'spotify.com': { source: 'lever', handle: 'spotify' },
  'netflix.com': { source: 'lever', handle: 'netflix' },
  'figma.com': { source: 'lever', handle: 'figma' },
  'dropbox.com': { source: 'lever', handle: 'dropbox' },
  'plaid.com': { source: 'lever', handle: 'plaid' },
  'coinbase.com': { source: 'lever', handle: 'coinbase' },
  'notion.so': { source: 'lever', handle: 'notion' },
  'slack.com': { source: 'lever', handle: 'slack' },
  'robinhood.com': { source: 'lever', handle: 'robinhood' },
  
  // Ashby companies
  'linear.app': { source: 'ashby', handle: 'linear' },
  'raycast.com': { source: 'ashby', handle: 'raycast' },
  'vercel.com': { source: 'ashby', handle: 'vercel' },
  'mercury.com': { source: 'ashby', handle: 'mercury' },
  'brex.com': { source: 'ashby', handle: 'brex' },
  'ramp.com': { source: 'ashby', handle: 'ramp' },
  'rippling.com': { source: 'ashby', handle: 'rippling' },
  'replit.com': { source: 'ashby', handle: 'replit' },
  'deel.com': { source: 'ashby', handle: 'deel' },
  'remote.com': { source: 'ashby', handle: 'remote' },
  
  // Workable companies
  'wework.com': { source: 'workable', handle: 'wework' },
  'typeform.com': { source: 'workable', handle: 'typeform' },
  'transferwise.com': { source: 'workable', handle: 'wise' },
  
  // Additional mappings for new companies
  'glean.com': { source: 'greenhouse', handle: 'glean' },
  'exotel.com': { source: 'greenhouse', handle: 'exotel' },
  'payu.com': { source: 'successfactors', handle: 'careers.payu.in' },
  'hiver.com': { source: 'greenhouse', handle: 'hiver' },
  'recro.io': { source: 'greenhouse', handle: 'recro' },
  'foxcorp.com': { source: 'greenhouse', handle: 'fox' },
  'jiostar.com': { source: 'greenhouse', handle: 'jiostar' },
  'blackduck.com': { source: 'greenhouse', handle: 'blackduck' },
  'enterprisebot.com': { source: 'greenhouse', handle: 'enterprisebot' },
  // PhonePe configured manually in database as smartrecruiters/PHONEPELIMITED
  // 'phonepe.com': { source: 'smartrecruiters', handle: 'PHONEPELIMITED' },
};

/** companies_domains.json, inlined so the file itself could be deleted. */
const DOMAINS: string[] = [
  '1password.com',
  '6sense.com',
  'abacus.ai',
  'abnormalsecurity.com',
  'acceldata.io',
  'acko.com',
  'adobe.com',
  'adyen.com',
  'aerospike.com',
  'affirm.com',
  'agoda.com',
  'ai4bharat.org',
  'aidash.com',
  'aiprise.com',
  'airbnb.com',
  'airbyte.com',
  'airwallex.com',
  'aiven.io',
  'akamai.com',
  'alpha-grep.com',
  'alphagrep.com',
  'amazon.com',
  'ambient.ai',
  'amd.com',
  'americanexpress.com',
  'angelone.in',
  'anthropic.com',
  'anyscale.com',
  'apna.co',
  'apollo.io',
  'appdynamics.com',
  'appian.com',
  'apple.com',
  'appsmith.com',
  'apptio.com',
  'aptportfolio.com',
  'aqr.com',
  'aquis.com',
  'arcesium.com',
  'arintra.com',
  'arista.com',
  'arm.com',
  'arrowstreetcapital.com',
  'aspora.com',
  'astronomer.io',
  'atlan.com',
  'atlassian.com',
  'autodesk.com',
  'avalara.com',
  'avepoint.com',
  'avoca.ai',
  'bamfunds.com',
  'bestexresearch.com',
  'bharatpe.com',
  'bitgo.com',
  'blackline.com',
  'blackrock.com',
  'blinkhealth.com',
  'blinkit.com',
  'block.xyz',
  'bloomberg.com',
  'bloomreach.com',
  'booking.com',
  'bookingholdings.com',
  'box.com',
  'bp.com',
  'braze.com',
  'brevanhoward.com',
  'brex.com',
  'broadcom.com',
  'browser-use.com',
  'browserbase.com',
  'browserstack.com',
  'bytedance.com',
  'camunda.com',
  'canva.com',
  'capitalone.com',
  'careem.com',
  'carousell.com',
  'cars24.com',
  'cash.app',
  'cashfree.com',
  'caxton.com',
  'cboe.com',
  'celonis.com',
  'certifyos.com',
  'chainalysis.com',
  'chargebee.com',
  'checkout.com',
  'chevron.com',
  'chime.com',
  'chronosphere.io',
  'ciroos.ai',
  'cisco.com',
  'citadel.com',
  'citadelsecurities.com',
  'citi.com',
  'clari.com',
  'clay.com',
  'cleartrip.com',
  'clickhouse.com',
  'cloudera.com',
  'cloudflare.com',
  'clumio.com',
  'cmegroup.com',
  'cockroachlabs.com',
  'coderabbit.ai',
  'cohesity.com',
  'coinbase.com',
  'coindcx.com',
  'coinswitch.co',
  'composio.dev',
  'confluent.io',
  'consensys.io',
  'coralogix.com',
  'coram.ai',
  'couchbase.com',
  'coupang.com',
  'cred.club',
  'cribl.io',
  'crowdstrike.com',
  'cubist.com',
  'cure.fit',
  'cvent.com',
  'dagster.io',
  'databricks.com',
  'datadoghq.com',
  'davinciderivatives.com',
  'davincitrading.com',
  'daytona.io',
  'db.com',
  'dbt.com',
  'deel.com',
  'deliveroo.co.uk',
  'deliveroo.com',
  'deliveryhero.com',
  'dell.com',
  'deshaw.com',
  'deshawindia.com',
  'devrev.ai',
  'diagrid.io',
  'digitalocean.com',
  'directi.com',
  'discord.com',
  'disney.com',
  'district.in',
  'docusign.com',
  'dolatcapital.com',
  'doordash.com',
  'dpworld.com',
  'dream11.com',
  'dreamsports.com',
  'dreamsports.group',
  'dremio.com',
  'dropbox.com',
  'druva.com',
  'drw.com',
  'duckduckgo.com',
  'e2b.dev',
  'ebay.com',
  'ebullientsecurities.com',
  'eigenlayer.xyz',
  'eightfold.ai',
  'elastic.co',
  'emergent.sh',
  'endorlabs.com',
  'enterpret.com',
  'equinix.com',
  'esteeadvisors.com',
  'estuary.dev',
  'eternal.com',
  'ethoslife.com',
  'exoduspoint.com',
  'exotel.com',
  'expedia.com',
  'expediagroup.com',
  'f5.com',
  'falconx.io',
  'fastly.com',
  'fb.com',
  'fi.money',
  'fidelity.com',
  'figma.com',
  'finch.com',
  'finix.com',
  'fiserv.com',
  'fivetran.com',
  'flipkart.com',
  'flowtraders.com',
  'fly.io',
  'fmr.com',
  'fortanix.com',
  'fourkites.com',
  'freshworks.com',
  'furtherai.com',
  'games24x7.com',
  'gameskraft.com',
  'genesys.com',
  'getmaxim.ai',
  'getphyllo.com',
  'getvantage.co',
  'getyourguide.com',
  'github.com',
  'gitlab.com',
  'glance.com',
  'glean.com',
  'globalliquiditypartners.com',
  'globalpayments.com',
  'gnani.ai',
  'godaddy.com',
  'gohighlevel.com',
  'goibibo.com',
  'gojek.com',
  'gokwik.co',
  'goldmansachs.com',
  'gomotive.com',
  'gong.io',
  'goodscore.app',
  'google.com',
  'gotyme.com',
  'grab.com',
  'grafana.com',
  'gravitontrading.com',
  'grofers.com',
  'groundcover.com',
  'groww.com',
  'groww.in',
  'guidepoint.com',
  'guidewire.com',
  'gupshup.io',
  'gusto.com',
  'hammerspace.com',
  'hamming.ai',
  'haptik.ai',
  'harness.io',
  'hashicorp.com',
  'hasura.io',
  'headout.com',
  'highradius.com',
  'highspot.com',
  'hightouch.com',
  'hingehealth.com',
  'home.barclays',
  'hotstar.com',
  'hubspot.com',
  'hudsonrivertrading.com',
  'humanarchive.com',
  'hyperswitch.io',
  'icertis.com',
  'illumio.com',
  'imc.com',
  'indeed.com',
  'infinera.com',
  'inmobi.com',
  'innovativehealth.com',
  'insider.in',
  'insightsoftware.com',
  'instabase.com',
  'instacart.com',
  'instamart.com',
  'instawork.com',
  'intel.com',
  'intuit.com',
  'janestreet.com',
  'jfrog.com',
  'jio.com',
  'jiostar.com',
  'jpmorgan.com',
  'jumptrading.com',
  'juniper.net',
  'jupiter.money',
  'juspay.in',
  'justeattakeaway.com',
  'keysight.com',
  'kite.trade',
  'klarna.com',
  'klaviyo.com',
  'komprise.com',
  'konghq.com',
  'kotak.com',
  'kotaksecurities.com',
  'kraken.com',
  'krutrim.com',
  'lambdatest.com',
  'launchdarkly.com',
  'lepton.ai',
  'lightfurygames.com',
  'linear.app',
  'linkedin.com',
  'litellm.ai',
  'liveramp.com',
  'locus.sh',
  'lowes.com',
  'lseg.com',
  'lululemon.com',
  'lyft.com',
  'madkudu.com',
  'maersk.com',
  'magicpin.in',
  'magictap.in',
  'makeo.app',
  'marqeta.com',
  'marvell.com',
  'mastercard.com',
  'materialize.com',
  'mavensecurities.com',
  'medallia.com',
  'media.net',
  'mediatek.com',
  'meesho.com',
  'menlosecurity.com',
  'meta.com',
  'micron.com',
  'microsoft.com',
  'microstrategy.com',
  'mimecast.com',
  'min.io',
  'mindtickle.com',
  'mixpanel.com',
  'mlp.com',
  'moloco.com',
  'mongodb.com',
  'monzo.com',
  'moodys.com',
  'moonfrog.com',
  'morganstanley.com',
  'motorq.com',
  'mpl.live',
  'mudrakshmcshaw.com',
  'mulesoft.com',
  'myntra.com',
  'nanonets.com',
  'navi.com',
  'nebius.com',
  'neon.tech',
  'netapp.com',
  'netflix.com',
  'netskope.com',
  'newrelic.com',
  'nexcorio.com',
  'nexla.com',
  'nexthink.com',
  'nice.com',
  'nightfall.ai',
  'nike.com',
  'nksecurities.com',
  'nokia.com',
  'nomura.com',
  'noon.com',
  'notion.so',
  'nutanix.com',
  'nvidia.com',
  'nxp.com',
  'observe.ai',
  'observeinc.com',
  'obsidiancapital.in',
  'okta.com',
  'olacabs.com',
  'olaelectric.com',
  'omio.com',
  'omnissa.com',
  'onehouse.ai',
  'onepay.com',
  'onetrust.com',
  'openai.com',
  'openfinancial.com',
  'openfx.com',
  'openobserve.ai',
  'oportun.com',
  'optiver.com',
  'optum.com',
  'oracle.com',
  'osfin.ai',
  'pagerduty.com',
  'palantir.com',
  'paloaltonetworks.com',
  'paypal.com',
  'paypay.ne.jp',
  'paysafe.com',
  'paytm.com',
  'paytmmoney.com',
  'payu.com',
  'payu.in',
  'people.ai',
  'pepsico.com',
  'perfios.com',
  'perplexity.ai',
  'persistent.com',
  'phonepe.com',
  'pingcap.com',
  'pinterest.com',
  'pixis.ai',
  'plaid.com',
  'planetscale.com',
  'playgames24x7.com',
  'plutusresearch.com',
  'pocketfm.com',
  'point72.com',
  'polygon.technology',
  'portkey.ai',
  'poshmark.com',
  'posthog.com',
  'postman.com',
  'pragmatike.com',
  'prefect.io',
  'procedure.tech',
  'procore.com',
  'progress.com',
  'project44.com',
  'proofpoint.com',
  'propertyfinder.ae',
  'proximity.tech',
  'ptc.com',
  'purestorage.com',
  'qnance.com',
  'quadeye.com',
  'qualcomm.com',
  'qualtrics.com',
  'quantboxresearch.com',
  'quatick.com',
  'qube-rt.com',
  'questdb.io',
  'quince.com',
  'railway.app',
  'rambus.com',
  'ramp.com',
  'rapido.bike',
  'razorpay.com',
  'recro.io',
  'reddit.com',
  'redis.io',
  'redpanda.com',
  'relevanceai.com',
  'reltio.com',
  'remote.com',
  'rentec.com',
  'retool.com',
  'revolut.com',
  'ring.com',
  'ringcentral.com',
  'rippling.com',
  'robinhood.com',
  'roblox.com',
  'rocketium.com',
  'roku.com',
  'rox.com',
  'rubrik.com',
  'saaslabs.co',
  'safe.security',
  'salesforce.com',
  'sambasafety.com',
  'samsara.com',
  'samsung.com',
  'sap.com',
  'sarvam.ai',
  'scale.com',
  'schonfeld.com',
  'scopex.money',
  'scylladb.com',
  'sentinelone.com',
  'sentry.io',
  'servicemax.com',
  'servicenow.com',
  'servicetitan.com',
  'setu.co',
  'sharechat.co',
  'shopee.com',
  'shopify.com',
  'sig.com',
  'signoz.io',
  'singlestore.com',
  'sixt.com',
  'sixthstreet.com',
  'skillz.com',
  'slack.com',
  'sliceit.com',
  'smallcase.com',
  'smallest.ai',
  'smartsheet.com',
  'snap.com',
  'snowflake.com',
  'snyk.io',
  'societegenerale.com',
  'soket.ai',
  'spectrocloud.com',
  'spinny.com',
  'splunk.com',
  'spotify.com',
  'sprinklr.com',
  'sprinto.com',
  'squarepoint-capital.com',
  'ssctech.com',
  'starburst.io',
  'startree.ai',
  'statestreet.com',
  'strac.io',
  'stripe.com',
  'successpact.com',
  'sumologic.com',
  'supabase.com',
  'super.money',
  'superagi.com',
  'surveymonkey.com',
  'swiggy.com',
  'swiggy.in',
  'swishx.com',
  'swissre.com',
  'synchrony.com',
  'synopsys.com',
  'tabby.ai',
  'tailscale.com',
  'take2games.com',
  'talabat.com',
  'tamara.co',
  'target.com',
  'tekion.com',
  'tekioncorp.com',
  'temporal.io',
  'teradata.com',
  'tesco.com',
  'testsigma.com',
  'thetradedesk.com',
  'thirdchair.ai',
  'thomsonreuters.com',
  'thoughtspot.com',
  'ti.com',
  'tibco.com',
  'tidal.cloud',
  'tidb.com',
  'tigrisdata.com',
  'tiktok.com',
  'tilt.com',
  'timescale.com',
  'toasttab.com',
  'tower-research.com',
  'tradelab.in',
  'tradl.ai',
  'transak.com',
  'trexquant.com',
  'trilogy.com',
  'tripadvisor.com',
  'trumid.com',
  'tsenta.com',
  'turboml.com',
  'turing.com',
  'twilio.com',
  'two.ai',
  'twosigma.com',
  'uber.com',
  'ubs.com',
  'uhg.com',
  'uipath.com',
  'urbancompany.com',
  'usemultiplier.com',
  'vanta.com',
  'vastdata.com',
  'veeam.com',
  'veesion.io',
  'veeva.com',
  'vercel.com',
  'virtu.com',
  'visa.com',
  'vmware.com',
  'walmart.com',
  'wandb.ai',
  'wayfair.com',
  'waymo.com',
  'wayve.ai',
  'wbd.com',
  'wexinc.com',
  'whatfix.com',
  'wintermute.com',
  'winzo.com',
  'wise.com',
  'wiz.io',
  'wolt.com',
  'workday.com',
  'worldpay.com',
  'worldquant.com',
  'xpaycheckout.com',
  'xtxmarkets.com',
  'you.co',
  'yugabyte.com',
  'zalando.com',
  'zamp.ai',
  'zamp.finance',
  'zapier.com',
  'zepto.com',
  'zeptonow.com',
  'zerodha.com',
  'zerohash.com',
  'zeta.com',
  'zeta.tech',
  'zetaglobal.com',
  'zomato.com',
  'zoom.us',
  'zoominfo.com',
  'zscaler.com',
  'zuora.com',
  'zynga.com',
];

// ---------------------------------------------------------------------------
// 1. The curated 50-LPA list: source, tier and pay band are already decided
// ---------------------------------------------------------------------------

async function seedCuratedList(): Promise<void> {
  const rows = JSON.parse(readFileSync(CURATED_URL, 'utf8')) as CuratedRow[];
  let created = 0;

  for (const row of rows) {
    const existing = await prisma.company.findUnique({
      where: { source_handle: { source: row.source, handle: row.handle } },
      select: { id: true },
    });
    await prisma.company.upsert({
      where: { source_handle: { source: row.source, handle: row.handle } },
      create: {
        name: row.company,
        source: row.source,
        handle: row.handle,
        enabled: true,
        officialDomain: row.domain || null,
        tier: row.tier || null,
        sde2CtcLpa: row.sde2_ctc_lpa || null,
        needsAdapter: row.needsAdapter ?? false,
      },
      update: {
        name: row.company,
        enabled: true,
        officialDomain: row.domain || undefined,
        tier: row.tier || null,
        sde2CtcLpa: row.sde2_ctc_lpa || null,
        needsAdapter: row.needsAdapter ?? false,
      },
    });
    if (!existing) created++;
  }

  console.log(`50-LPA list: ${rows.length} row(s), ${created} new, ${rows.length - created} updated`);
}

// ---------------------------------------------------------------------------
// 2. The hand-built list: source and handle from the mapping or the job links
// ---------------------------------------------------------------------------

function determineSource(domain: string): string {
  if (COMPANY_ATS_MAPPING[domain]) return COMPANY_ATS_MAPPING[domain].source;

  const allLinks = HAND_COMPANIES.find((c) => c.domain === domain)?.job_links ?? [];
  for (const link of allLinks) {
    if (link.includes('greenhouse.io')) return 'greenhouse';
    if (link.includes('lever.co')) return 'lever';
    if (link.includes('ashby')) return 'ashby';
    if (link.includes('workable.com')) return 'workable';
    if (link.includes('myworkdayjobs.com')) return 'workday';
  }
  return 'careers-page';
}

function determineHandle(domain: string, jobLinks: string[]): string {
  if (COMPANY_ATS_MAPPING[domain]) return COMPANY_ATS_MAPPING[domain].handle;

  for (const link of jobLinks) {
    const greenhouse = link.match(/greenhouse\.io\/([^/]+)/);
    if (greenhouse) return greenhouse[1]!;
    const lever = link.match(/lever\.co\/([^/]+)/);
    if (lever) return lever[1]!;
    const ashby = link.match(/ashbyhq\.com\/([^/]+)/);
    if (ashby) return ashby[1]!;
    const workable = link.match(/([^.]+)\.workable\.com/);
    if (workable) return workable[1]!;
  }
  return domain;
}

async function seedHandList(): Promise<void> {
  let processed = 0;
  let errors = 0;

  for (const c of HAND_COMPANIES) {
    try {
      const source = determineSource(c.domain);
      const handle = determineHandle(c.domain, c.job_links);
      await prisma.company.upsert({
        where: { source_handle: { source, handle } },
        create: { name: c.company, source, handle, enabled: true, officialDomain: c.domain },
        update: { name: c.company, enabled: true, officialDomain: c.domain },
      });
      processed++;
    } catch (error) {
      console.error(`x ${c.company}: ${(error as Error).message}`);
      errors++;
    }
  }

  console.log(`Hand-built list: ${processed} upserted, ${errors} error(s)`);
}

// ---------------------------------------------------------------------------
// 3. The domain list: probe the board APIs, else crawl a careers page
// ---------------------------------------------------------------------------

// Labels that are public suffixes, not the company: deliveroo.co.uk -> deliveroo.
const SECOND_LEVEL = new Set(['co', 'com', 'net', 'org', 'ac', 'ne', 'or', 'go', 'edu', 'gov', 'mil', 'int']);
// TLDs that are generic: on a two-label domain the company is the first label
// (zeta.tech -> zeta). Anything else (home.barclays -> barclays) is also tried.
const GENERIC_TLD = new Set(
  `com net org edu gov mil int io ai co in us uk app dev xyz tech live bike group finance cloud today me tv cc ws gg im ly
   be at by my no on up we do go hi he ox ex ax ix ux qz cx gs ms ps rs vc ac ad ae af ag al ao aq ar as aw az ba bb bd bf
   bg bh bi bj bl bm bn bo bq br bs bt bv bw bz ca cd cf cg ch ci ck cl cm cn cr cu cv cw cy cz de dj dk dm dz ec ee eg eh
   er es et eu fi fj fk fo fr ga gb gd ge gf gh gi gl gm gn gp gq gr gt gu gw gy hk hm hn hr ht hu id ie il iq ir is it je
   jm jo jp ke kg kh ki km kn kp kr kw ky kz la lb lc li lk lr ls lt lu lv ma mc md mg mh mk ml mm mn mo mp mq mr mt mu mv
   mw mx mz na nc ne nf ng ni nl np nr nu nz om pa pe pf pg ph pk pl pm pn pr pt pw py qa re ro rs ru rw sa sb sc sd se sg
   si sj sk sl sm sn sr ss st su sv sx sy sz tc td tf tg th tj tk tl tm tn to tt ua ug um uy uz va vc ve vg vi vn vu wf ye
   yt za zm zw jobs mobi museum tel travel aero asia cat coop xxx post idv biz info name pro shop store site online digital
   agency solutions systems software network ventures capital partners holdings international global world life company
   enterprises industries labs security money zone world wide group today live online tech`.split(/\s+/),
);
const RESERVED_SLUG = new Set(['embed', 'jobs', 'job', 'apply', 'api', 'search', 'j', '']);

function baseLabels(domain: string): string[] {
  const labels = domain.split('.');
  if (labels.length >= 3 && SECOND_LEVEL.has(labels[labels.length - 2]!) && labels[labels.length - 1]!.length === 2) {
    return labels.slice(0, -2);
  }
  return labels.slice(0, -1);
}

/** Slugs a board for this domain plausibly uses. */
function slugCandidates(domain: string): string[] {
  const labels = domain.split('.');
  const base = baseLabels(domain);
  const stems = new Set<string>();
  for (const sep of ['', '-', '_']) stems.add(base.join(sep));
  if (base.length > 1) stems.add(base[base.length - 1]!);
  // Brand TLDs: home.barclays is Barclays, zeta.tech is Zeta (filtered above).
  if (labels.length === 2 && labels[1]!.length >= 4 && !GENERIC_TLD.has(labels[1]!)) stems.add(labels[1]!);
  return [...stems].filter((s) => s.length >= 3 && !RESERVED_SLUG.has(s));
}

/** Dedupe key: the domain stem with all separators removed. */
function dedupeKey(domain: string): string {
  return baseLabels(domain).join('').replace(/[^a-z0-9]/g, '');
}

function prettify(stem: string): string {
  return stem
    .split(/[-_]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

/** Same company, allowing "JPMorgan" to match a board named "JPMorgan Chase". */
function nameMatches(boardName: string | undefined, stem: string): boolean {
  if (!boardName) return false;
  const a = normalizeName(boardName);
  const b = normalizeName(stem);
  if (!a || !b) return false;
  return a === b || (Math.min(a.length, b.length) >= 4 && (a.includes(b) || b.includes(a)));
}

interface ProbeResult {
  source: string;
  handle: string;
  openings: number;
  name?: string;
  named: boolean;
}

const PROBES: { source: string; read: (slug: string) => Promise<{ openings: number; name?: string }> }[] = [
  {
    source: 'greenhouse',
    read: async (slug) => {
      const enc = encodeURIComponent(slug);
      const [board, jobs] = await Promise.all([
        getJson<{ name?: string }>(`https://boards-api.greenhouse.io/v1/boards/${enc}`),
        getJson<{ jobs?: unknown[] }>(`https://boards-api.greenhouse.io/v1/boards/${enc}/jobs`),
      ]);
      return { openings: jobs.jobs?.length ?? 0, name: board.name };
    },
  },
  {
    source: 'ashby',
    read: async (slug) => {
      const data = await getJson<{ jobs?: unknown[] }>(`https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(slug)}`);
      return { openings: data.jobs?.length ?? 0 };
    },
  },
  {
    source: 'lever',
    read: async (slug) => {
      const data = await getJson<unknown[]>(`https://api.lever.co/v0/postings/${encodeURIComponent(slug)}?mode=json`);
      return { openings: Array.isArray(data) ? data.length : 0 };
    },
  },
  {
    source: 'workable',
    read: async (slug) => {
      const data = await getJson<{ name?: string; jobs?: unknown[] }>(
        `https://apply.workable.com/api/v1/widget/accounts/${encodeURIComponent(slug)}`,
      );
      return { openings: data.jobs?.length ?? 0, name: data.name };
    },
  },
];

async function probeBoards(domain: string): Promise<ProbeResult[]> {
  const stems = slugCandidates(domain);
  const primary = prettify(baseLabels(domain).join('-'));
  const hits: ProbeResult[] = [];
  await Promise.all(
    stems.flatMap((slug) =>
      PROBES.map(async (probe) => {
        try {
          const r = await probe.read(slug);
          const named = nameMatches(r.name, slug) || nameMatches(r.name, primary);
          // A named board must name itself after us; a nameless one must have jobs.
          if (r.name ? named : r.openings > 0) {
            hits.push({ source: probe.source, handle: slug, openings: r.openings, name: r.name, named });
          }
        } catch {
          /* board does not exist */
        }
      }),
    ),
  );
  // Verified names first, then the busiest board, then probe order.
  const order = PROBES.map((p) => p.source);
  hits.sort((a, b) => Number(b.named) - Number(a.named) || b.openings - a.openings || order.indexOf(a.source) - order.indexOf(b.source));
  return hits;
}

/** First of /careers, /jobs or the homepage that answers. */
async function careersUrl(domain: string): Promise<string> {
  for (const path of ['/careers', '/jobs', '/']) {
    try {
      const res = await fetch(`https://${domain}${path}`, {
        redirect: 'follow',
        signal: AbortSignal.timeout(10_000),
        headers: { 'user-agent': BROWSER_UA, accept: 'text/html' },
      });
      if (res.status < 400) return res.url;
    } catch {
      /* try the next */
    }
  }
  return `https://${domain}`;
}

async function pool<T>(items: T[], size: number, fn: (item: T) => Promise<void>) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      while (next < items.length) await fn(items[next++]!);
    }),
  );
}

const readable = (source: string, handle: string) => source !== 'careers-page' || /^https?:\/\//i.test(handle);

async function seedDomainList(): Promise<void> {
  const curated = JSON.parse(readFileSync(CURATED_URL, 'utf8')) as CuratedRow[];
  const curatedDomains = new Set(curated.filter((r) => readable(r.source, r.handle)).map((r) => r.domain));

  // Dedupe the input by domain stem; skip what the curated list already covers.
  const seen = new Set<string>();
  const todo: string[] = [];
  for (const raw of DOMAINS) {
    const domain = raw.trim().toLowerCase();
    const key = dedupeKey(domain);
    if (!key || seen.has(key) || curatedDomains.has(domain)) continue;
    seen.add(key);
    todo.push(domain);
  }
  console.log(`Domains: ${DOMAINS.length} -> ${todo.length} unique after dedupe and curated-list overlap`);

  // Existing rows we can adopt instead of duplicating: keyed by domain.
  const existing = await prisma.company.findMany({
    select: { id: true, name: true, source: true, handle: true, officialDomain: true },
  });
  const byDomain = new Map<string, (typeof existing)[number]>();
  for (const row of existing) {
    const keys = [row.officialDomain];
    if (/^https?:\/\//i.test(row.handle)) {
      try {
        keys.push(new URL(row.handle).hostname.replace(/^www\./, ''));
      } catch { /* not a url */ }
    } else if (row.handle.includes('.')) {
      keys.push(row.handle.replace(/^www\./, ''));
    }
    for (const k of keys) if (k) byDomain.set(k.toLowerCase(), row);
  }

  const stats = { ats: 0, careers: 0, failed: 0 };
  let done = 0;

  await pool(todo, 12, async (domain) => {
    try {
      const stem = prettify(baseLabels(domain).join('-'));
      const hits = await probeBoards(domain);
      const best = hits[0];
      const source = best?.source ?? 'careers-page';
      const handle = best?.handle ?? (await careersUrl(domain));
      const name = best?.name?.trim() || stem;

      const bySourceHandle = await prisma.company.findUnique({
        where: { source_handle: { source, handle } },
        select: { id: true },
      });
      const placeholder = byDomain.get(domain);

      if (bySourceHandle) {
        await prisma.company.update({
          where: { id: bySourceHandle.id },
          data: { name, enabled: true, officialDomain: domain },
        });
        // A careers-page placeholder for the same domain is now redundant.
        if (placeholder && placeholder.id !== bySourceHandle.id && placeholder.source === 'careers-page') {
          await prisma.company.update({ where: { id: placeholder.id }, data: { enabled: false } }).catch(() => {});
        }
      } else if (placeholder) {
        await prisma.company.update({
          where: { id: placeholder.id },
          data: { name, source, handle, enabled: true, officialDomain: domain },
        });
      } else {
        await prisma.company.create({
          data: { name, source, handle, enabled: true, officialDomain: domain },
        });
      }

      if (source === 'careers-page') stats.careers++;
      else stats.ats++;
      if (++done % 50 === 0) console.log(`  ...${done}/${todo.length}`);
    } catch (err) {
      stats.failed++;
      console.error(`  x ${domain}: ${(err as Error).message}`);
    }
  });

  console.log(`Domains done. ATS boards: ${stats.ats}, careers-page: ${stats.careers}, failed: ${stats.failed}`);
}

// ---------------------------------------------------------------------------
// Optional: verify the careers pages the domain pass could not resolve
// ---------------------------------------------------------------------------

async function verifyCareersPages(): Promise<void> {
  const rows = await prisma.company.findMany({
    where: { enabled: true, source: 'careers-page', officialDomain: { not: null }, verifiedAt: null },
    select: { id: true, name: true, officialDomain: true },
    orderBy: { createdAt: 'asc' },
  });
  console.log(`Verifying ${rows.length} careers-page companies...`);
  let done = 0, found = 0, failed = 0;
  await pool(rows, 4, async (row) => {
    try {
      const added = await verifyEmployer(row.name, `https://${row.officialDomain}`);
      found += added;
    } catch (err) {
      failed++;
      await prisma.company.update({
        where: { id: row.id },
        data: { lastDiscoveryAt: new Date(), discoveryNote: `Verification failed: ${String(err)}` },
      }).catch(() => {});
    }
    if (++done % 25 === 0) console.log(`  ...${done}/${rows.length} (${found} boards found)`);
  });
  console.log(`Verify done. Processed: ${done}, boards registered: ${found}, failed: ${failed}`);
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

const mode = process.argv[2] ?? 'seed';
if (mode === 'seed' || mode === 'all') {
  await seedCuratedList();
  await seedHandList();
  await seedDomainList();
}
if (mode === 'verify' || mode === 'all') await verifyCareersPages();
await prisma.$disconnect();
